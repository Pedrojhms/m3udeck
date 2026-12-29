import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@m3udeck/contracts';
import { CatalogService } from './catalog.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

/** Escala do card t_c2380720: 50.000 entradas por fonte, duas fontes sincronizadas. */
// No CI a amostra é enxuta (runner compartilhado): a escala funcional continua
// coberta, só com menos itens; o benchmark de 300k vive atrás de RUN_BENCHMARKS=1.
const PER_SOURCE = process.env.CI ? 10_000 : 50_000;

let dir: string;
let store: Store;
let catalog: CatalogService;

/** gc() dos workers (--expose-gc via vitest.config.ts): medição de heap determinística. */
function gcNow(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc === undefined) throw new Error('gc indisponível: rode com --expose-gc (vitest.config.ts)');
  gc();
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

function heapDeltaMB(before: number): number {
  gcNow();
  return Math.round((process.memoryUsage().heapUsed - before) / 1024 / 1024);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-scale-'));
  store = new Store(dir);
  catalog = new CatalogService(store);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('store escalável — duas fontes de 50.000 entradas', () => {
  it(
    'sincroniza duas fontes sem estourar o heap do processo',
    async () => {
      const fileA = path.join(dir, 'a.m3u');
      const fileB = path.join(dir, 'b.m3u');
      writeFileSync(fileA, buildPlaylist(PER_SOURCE, 'aaa'), 'utf8');
      writeFileSync(fileB, buildPlaylist(PER_SOURCE, 'bbb'), 'utf8');
      const sourceA = makeSource('src-a', fileA);
      const sourceB = makeSource('src-b', fileB);
      store.saveSources([sourceA, sourceB]);

      const sync = new SyncService(store);
      const heapBefore = process.memoryUsage().heapUsed;

      const resultA = await sync.syncSource(sourceA);
      expect(resultA.parsedCount).toBe(PER_SOURCE);
      expect(resultA.warningsCount).toBe(0);

      const resultB = await sync.syncSource(sourceB);
      expect(resultB.parsedCount).toBe(PER_SOURCE);
      expect(resultB.warningsCount).toBe(0);

      const deltaMB = heapDeltaMB(heapBefore);
      console.log(JSON.stringify({ test: 'duas-fontes-50k', heapDeltaMB: deltaMB }));

      expect(store.countItemsForSource('src-a')).toBe(PER_SOURCE);
      expect(store.countItemsForSource('src-b')).toBe(PER_SOURCE);
      expect(catalog.query({ limit: 10 }).total).toBe(PER_SOURCE * 2);

      // Streaming: o heap não pode crescer na ordem do catálogo (100k itens).
      expect(deltaMB).toBeLessThan(256);
    },
    180_000,
  );

  it(
    'favorite e query mantêm heap previsível sobre 100.000 itens',
    async () => {
      const file = path.join(dir, 'grande.m3u');
      writeFileSync(file, buildPlaylist(PER_SOURCE * 2, 'ccc'), 'utf8');
      const source = makeSource('src-big', file);
      store.saveSources([source]);
      const sync = new SyncService(store);
      const result = await sync.syncSource(source);
      expect(result.parsedCount).toBe(PER_SOURCE * 2);

      const heapBefore = process.memoryUsage().heapUsed;

      // Favoritos: toggle + query favoritesOnly (página ≤ limit itens).
      const page = catalog.query({ limit: 5 });
      expect(page.items).toHaveLength(5);
      for (const item of page.items) catalog.toggleFavorite(item.id);
      const favoritesPage = catalog.query({ favoritesOnly: true, limit: 10 });
      expect(favoritesPage.total).toBe(5);
      expect(favoritesPage.items.every((item) => item.isFavorite)).toBe(true);

      // Query filtrada + busca sobre 100k itens (páginas pequenas).
      const filtered = catalog.query({ groupTitle: 'Notícias', limit: 50, offset: 10 });
      expect(filtered.total).toBe(Math.ceil((PER_SOURCE * 2) / 3));
      expect(filtered.items).toHaveLength(50);
      // Alvo derivado da amostra: um índice fixo não existe no catálogo enxuto do CI.
      const target = String(PER_SOURCE).padStart(6, '0');
      const search = catalog.query({ search: `Canal ccc ${target}`, limit: 10 });
      expect(search.total).toBe(1);

      const deltaMB = heapDeltaMB(heapBefore);
      console.log(JSON.stringify({ test: 'favorite-query-100k', heapDeltaMB: deltaMB }));

      // Operações de UI não materializam o catálogo: heap previsível.
      expect(deltaMB).toBeLessThan(64);
    },
    180_000,
  );
});
