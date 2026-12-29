import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@m3udeck/contracts';
import { CatalogService } from './catalog.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

/** Escala real das playlists em channels/: 300.000+ entradas. */
const ITEM_COUNT = 300_000;

/**
 * O benchmark de 300k é pesado para o runner compartilhado do CI (windows-latest
 * roda store-scale em paralelo e o sync estoura o orçamento). No CI ele só roda
 * com RUN_BENCHMARKS=1 (ou via script dedicado `npm run bench`); localmente o
 * `npm test` mantém a validação de escala. store-scale.test.ts continua cobrindo
 * a escala funcional com amostra enxuta no CI.
 */
const RUN_BENCH = process.env.RUN_BENCHMARKS === '1';

let dir: string;
let store: Store;
let catalog: CatalogService;

function buildPlaylist(count: number): string {
  const lines: string[] = ['#EXTM3U'];
  for (let i = 0; i < count; i += 1) {
    const group = i % 3 === 0 ? 'Notícias' : i % 3 === 1 ? 'Esportes' : 'Variedades';
    lines.push(`#EXTINF:-1 group-title="${group}",Canal ${String(i).padStart(6, '0')}`);
    lines.push(`https://stream.example/canal-${i}.m3u8`);
  }
  return lines.join('\n');
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-bench-'));
  store = new Store(dir);
  catalog = new CatalogService(store);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe.runIf(RUN_BENCH || !process.env.CI)('benchmark 300.000 itens', () => {
  it(
    'parseia em streaming, sincroniza em lotes e consulta via SQL 300.000 itens',
    async () => {
      const file = path.join(dir, 'grande.m3u');
      writeFileSync(file, buildPlaylist(ITEM_COUNT), 'utf8');

      const source: PlaylistSource = {
        id: 'bench',
        name: 'Benchmark',
        kind: 'file',
        location: file,
        categoryHint: 'auto',
        enabled: true,
        autoRefresh: false,
        lastSyncedAt: null,
        itemCount: 0,
        lastError: null,
      };
      store.saveSources([source]);

      const sync = new SyncService(store);
      const syncStart = performance.now();
      const result = await sync.syncSource(source);
      const syncMs = performance.now() - syncStart;

      expect(result.parsedCount).toBe(ITEM_COUNT);
      expect(result.warningsCount).toBe(0);
      expect(store.countItemsForSource('bench')).toBe(ITEM_COUNT);

      // Consultas filtradas + paginação via SQL sobre 300.000 itens.
      const queryStart = performance.now();
      const page = catalog.query({ groupTitle: 'Notícias', limit: 100, offset: 50 });
      const queryMs = performance.now() - queryStart;
      expect(page.total).toBe(100_000);
      expect(page.items).toHaveLength(100);

      const groupsStart = performance.now();
      const groups = catalog.listGroups();
      const groupsMs = performance.now() - groupsStart;
      expect(groups).toHaveLength(3);
      expect(groups.reduce((acc, g) => acc + g.count, 0)).toBe(ITEM_COUNT);

      const searchStart = performance.now();
      const search = catalog.query({ search: 'Canal 042000', limit: 10 });
      const searchMs = performance.now() - searchStart;
      expect(search.total).toBe(1);

      // Busca por grupo (100k correspondências) e termo + categoria: tudo via
      // FTS5 (unicode61), sem o full-scan LIKE + json_extract 2× por consulta.
      const searchGroupStart = performance.now();
      const searchGroup = catalog.query({ search: 'esportes', limit: 10 });
      const searchGroupMs = performance.now() - searchGroupStart;
      expect(searchGroup.total).toBe(100_000);

      const searchCatStart = performance.now();
      const searchCat = catalog.query({ search: 'Canal 042', category: 'live', limit: 10 });
      const searchCatMs = performance.now() - searchCatStart;
      expect(searchCat.total).toBe(1_000);
      console.log(
        JSON.stringify({
          test: 'busca-300k',
          searchMs: Math.round(searchMs),
          searchGroupMs: Math.round(searchGroupMs),
          searchCatMs: Math.round(searchCatMs),
        }),
      );

      // Índice composto (category, title): filtro de categoria + ordenação por
      // título + LIMIT cedo na ordem do índice — sem ordenar a categoria inteira.
      // Critério de aceite do card: 1ª página por categoria < 200 ms em banco 300k.
      const catFirstStart = performance.now();
      const catFirstPage = catalog.query({ category: 'live', limit: 100, offset: 0 });
      const catFirstMs = performance.now() - catFirstStart;
      expect(catFirstPage.total).toBe(ITEM_COUNT);
      expect(catFirstPage.items).toHaveLength(100);

      // Offset profundo permanece como teste extra de escala.
      const catStart = performance.now();
      const catPage = catalog.query({ category: 'live', limit: 100, offset: 50_000 });
      const catMs = performance.now() - catStart;
      expect(catPage.total).toBe(ITEM_COUNT);
      expect(catPage.items).toHaveLength(100);

      // Margem generosa para máquinas lentas; o objetivo é provar escala, não microtimming.
      // Metas do card: 1ª página por categoria < 200 ms; offset profundo < 500 ms.
      // Busca 300k: teto ~300 ms para as formas do critério de aceite M5-F
      // (termo específico, busca+categoria, busca+grupo) — antes 5000 ms com o
      // full-scan LIKE. Isenção registrada pelo tech-lead (rodada 1 da revisão):
      // termo único genérico com >50k correspondências (ex.: 'esportes', 'c',
      // 'canal') tem orçamento próprio ≤2000 ms (medido 1404 ms pelo reviewer);
      // o teto ~300 ms segue valendo para as formas do critério de aceite.
      // CI (windows-latest) é ~8x mais lento que a máquina de dev: orçamento dedicado.
      const syncBudget = process.env.CI ? 300_000 : 120_000;
      const searchBudget = process.env.CI ? 2_400 : 300;
      const searchGroupBudget = process.env.CI ? 16_000 : 2_000;
      expect(syncMs).toBeLessThan(syncBudget);
      expect(queryMs).toBeLessThan(2_000);
      expect(groupsMs).toBeLessThan(5_000);
      expect(searchMs).toBeLessThan(searchBudget);
      expect(searchGroupMs).toBeLessThan(searchGroupBudget);
      expect(searchCatMs).toBeLessThan(searchBudget);
      expect(catFirstMs).toBeLessThan(200);
      expect(catMs).toBeLessThan(500);
    },
    // O timeout do teste precisa folga acima do orçamento de sync do CI
    // (300 s): em runner lento o sync consome o orçamento e o teste morria no
    // limite antes das asserções.
    600_000,
  );
});