import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@iptv/contracts';
import { CatalogService } from './catalog.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

const ITEM_COUNT = 10_500;

let dir: string;
let store: Store;
let catalog: CatalogService;

function buildPlaylist(count: number): string {
  const lines: string[] = ['#EXTM3U'];
  for (let i = 0; i < count; i += 1) {
    const group = i % 3 === 0 ? 'Notícias' : i % 3 === 1 ? 'Esportes' : 'Variedades';
    lines.push(`#EXTINF:-1 group-title="${group}",Canal ${String(i).padStart(5, '0')}`);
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
  rmSync(dir, { recursive: true, force: true });
});

describe('benchmark 10.000+ itens', () => {
  it('parseia, sincroniza e consulta 10.500 itens em os.tmpdir()', async () => {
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
    expect(store.loadItems()).toHaveLength(ITEM_COUNT);

    // Consultas filtradas + paginação sobre 10.500 itens.
    const queryStart = performance.now();
    const page = catalog.query({ groupTitle: 'Notícias', limit: 100, offset: 50 });
    const queryMs = performance.now() - queryStart;
    expect(page.total).toBe(3500);
    expect(page.items).toHaveLength(100);

    const groups = catalog.listGroups();
    expect(groups).toHaveLength(3);
    expect(groups.reduce((acc, g) => acc + g.count, 0)).toBe(ITEM_COUNT);

    const searchStart = performance.now();
    const search = catalog.query({ search: 'Canal 00042', limit: 10 });
    const searchMs = performance.now() - searchStart;
    expect(search.total).toBe(1);

    // Margem generosa para máquinas lentas; o objetivo é provar escala, não microtimming.
    expect(syncMs).toBeLessThan(15_000);
    expect(queryMs).toBeLessThan(5_000);
    expect(searchMs).toBeLessThan(5_000);
  });
});