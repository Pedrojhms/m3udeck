import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaylistSource } from '@m3udeck/contracts';
import { CatalogService } from './catalog.js';
import { Store, isSqliteAvailable } from './store.js';
import { SyncService } from './sync.js';

// Fallback legado (card t_c2380720): simula node:sqlite indisponível. O Store
// captura a falha do import na inicialização do módulo e cai no modo NDJSON —
// caminho exercitado em ambientes sem node:sqlite (Node < 22.13).
vi.mock('node:sqlite', () => {
  throw new Error('node:sqlite indisponível (teste de fallback legado)');
});

const PER_SOURCE = 50_000;

let dir: string;
let store: Store;
let catalog: CatalogService;

/** gc() dos workers (--expose-gc via vitest.config.ts): medição de heap determinística. */
function gcNow(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc === undefined) throw new Error('gc indisponível: rode com --expose-gc (vitest.config.ts)');
  gc();
}

function heapDeltaMB(before: number): number {
  gcNow();
  return Math.round((process.memoryUsage().heapUsed - before) / 1024 / 1024);
}

function buildPlaylist(count: number, urlPrefix: string): string {
  const lines: string[] = ['#EXTM3U'];
  for (let i = 0; i < count; i += 1) {
    const group = i % 3 === 0 ? 'Notícias' : i % 3 === 1 ? 'Esportes' : 'Variedades';
    lines.push(`#EXTINF:-1 group-title="${group}",Canal ${urlPrefix} ${String(i).padStart(6, '0')}`);
    lines.push(`https://stream.example/${urlPrefix}/canal-${i}.m3u8`);
  }
  return lines.join('\n');
}

function makeSource(id: string, file: string): PlaylistSource {
  return {
    id,
    name: `Fonte ${id}`,
    kind: 'file',
    location: file,
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-legacy-'));
  store = new Store(dir);
  catalog = new CatalogService(store);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('store legado (NDJSON, node:sqlite indisponível)', () => {
  it(
    'cai no modo NDJSON e sincroniza duas fontes de 50.000 entradas com append puro',
    async () => {
      expect(isSqliteAvailable()).toBe(false);

      const fileA = path.join(dir, 'a.m3u');
      const fileB = path.join(dir, 'b.m3u');
      writeFileSync(fileA, buildPlaylist(PER_SOURCE, 'aaa'), 'utf8');
      writeFileSync(fileB, buildPlaylist(PER_SOURCE, 'bbb'), 'utf8');
      const sourceA = makeSource('src-a', fileA);
      const sourceB = makeSource('src-b', fileB);
      store.saveSources([sourceA, sourceB]);

      const sync = new SyncService(store);
      const resultA = await sync.syncSource(sourceA);
      expect(resultA.parsedCount).toBe(PER_SOURCE);
      const resultB = await sync.syncSource(sourceB);
      expect(resultB.parsedCount).toBe(PER_SOURCE);

      // Append puro por lote: o NDJSON permanece íntegro (100k linhas válidas).
      expect(existsSync(path.join(dir, 'catalog.ndjson'))).toBe(true);
      expect(existsSync(path.join(dir, 'catalog.sqlite'))).toBe(false);
      expect(store.countItemsForSource('src-a')).toBe(PER_SOURCE);
      expect(store.countItemsForSource('src-b')).toBe(PER_SOURCE);
      expect(store.loadItems()).toHaveLength(PER_SOURCE * 2);

      // replaceItemsForSource legado reescreve em streaming e preserva a outra fonte.
      const replacement = store.loadItems().filter((item) => item.sourceId === 'src-a').slice(0, 10);
      store.replaceItemsForSource('src-a', replacement);
      expect(store.countItemsForSource('src-a')).toBe(10);
      expect(store.countItemsForSource('src-b')).toBe(PER_SOURCE);
    },
    180_000,
  );

  it(
    'favorite e query filtrada mantêm heap previsível sobre 100.000 itens no legado',
    async () => {
      const file = path.join(dir, 'grande.m3u');
      writeFileSync(file, buildPlaylist(PER_SOURCE * 2, 'ccc'), 'utf8');
      const source = makeSource('src-big', file);
      store.saveSources([source]);
      const sync = new SyncService(store);
      const result = await sync.syncSource(source);
      expect(result.parsedCount).toBe(PER_SOURCE * 2);

      gcNow();
      const heapBefore = process.memoryUsage().heapUsed;

      const page = catalog.query({ limit: 5 });
      expect(page.items).toHaveLength(5);
      for (const item of page.items) catalog.toggleFavorite(item.id);
      const favoritesPage = catalog.query({ favoritesOnly: true, limit: 10 });
      expect(favoritesPage.total).toBe(5);

      const filtered = catalog.query({ groupTitle: 'Esportes', limit: 50, offset: 5 });
      expect(filtered.total).toBe(Math.floor((PER_SOURCE * 2) / 3));
      expect(filtered.items).toHaveLength(50);

      // listGroups legado também agrega em streaming (3 grupos, sem load completo).
      const groups = catalog.listGroups();
      expect(groups).toHaveLength(3);
      expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(PER_SOURCE * 2);

      const deltaMB = heapDeltaMB(heapBefore);
      console.log(JSON.stringify({ test: 'legacy-favorite-query-100k', heapDeltaMB: deltaMB }));

      // Sem loadItems() por operação: o heap não cresce na ordem do catálogo.
      expect(deltaMB).toBeLessThan(48);
    },
    180_000,
  );
});
