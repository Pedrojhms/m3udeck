import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem, PlaylistSource } from '@m3udeck/contracts';
import { Store, isSqliteAvailable } from './store.js';

const dirs: string[] = [];
const stores: Store[] = [];

function makeStore(): Store {
  const dir = mkdtempSync(path.join(tmpdir(), 'iptv-store-'));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  return store;
}

function source(id: string): PlaylistSource {
  return {
    id,
    name: `Fonte ${id}`,
    kind: 'url',
    location: `https://example.com/${id}.m3u`,
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
  };
}

function item(id: string, sourceId: string, title: string): MediaItem {
  return {
    id,
    sourceId,
    title,
    streamUrl: `https://stream.example/${id}.m3u8`,
    category: 'live',
    groupTitle: 'Grupo',
    isFavorite: false,
  };
}

afterEach(() => {
  while (stores.length > 0) {
    stores.pop()?.close();
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Store', () => {
  it('persiste e recarrega fontes', () => {
    const store = makeStore();
    store.saveSources([source('s1'), source('s2')]);
    const reloaded = new Store(store.dir);
    stores.push(reloaded);
    expect(reloaded.loadSources()).toHaveLength(2);
    expect(reloaded.loadSources()[0]!.id).toBe('s1');
  });

  it('substitui itens de uma fonte sem afetar as outras', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1')]);
    store.replaceItemsForSource('s2', [item('b1', 's2', 'B1')]);
    store.replaceItemsForSource('s1', [item('a2', 's1', 'A2')]);
    const items = store.loadItems();
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.title).sort()).toEqual(['A2', 'B1']);
  });

  it('preserva favoritos e histórico entre re-sincronizações (IDs determinísticos)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('fixed-id', 's1', 'Canal')]);
    store.toggleFavorite('fixed-id');
    store.recordWatch('fixed-id', '2026-12-28T10:00:00.000Z', 42);

    // Re-sync: mesmo ID determinístico, novo título/posição.
    store.replaceItemsForSource('s1', [item('fixed-id', 's1', 'Canal Renomeado')]);

    expect(store.loadFavorites().has('fixed-id')).toBe(true);
    const history = store.loadHistory();
    expect(history['fixed-id']!.lastPositionSec).toBe(42);
  });

  it('remove itens de uma fonte', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1')]);
    store.replaceItemsForSource('s2', [item('b1', 's2', 'B1')]);
    store.removeItemsForSource('s1');
    const items = store.loadItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.sourceId).toBe('s2');
  });

  it('toggleFavorite alterna o estado', () => {
    const store = makeStore();
    expect(store.toggleFavorite('x')).toBe(true);
    expect(store.toggleFavorite('x')).toBe(false);
    expect(store.loadFavorites().has('x')).toBe(false);
  });

  it('setFavorite é idempotente por estado (nitpick #6)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1')]);
    // Ligar duas vezes converge para ligado — sem o efeito alternado do toggle.
    expect(store.setFavorite('a1', true)).toBe(true);
    expect(store.setFavorite('a1', true)).toBe(true);
    expect(store.loadFavorites().has('a1')).toBe(true);
    // Desligar duas vezes converge para desligado.
    expect(store.setFavorite('a1', false)).toBe(false);
    expect(store.setFavorite('a1', false)).toBe(false);
    expect(store.loadFavorites().has('a1')).toBe(false);
  });

  it('findItemById faz lookup indexado e invalida ao substituir/remover (nitpick 6)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1'), item('a2', 's1', 'A2')]);
    expect(store.findItemById('a1')?.title).toBe('A1');
    expect(store.findItemById('a2')?.title).toBe('A2');
    expect(store.findItemById('z')).toBeUndefined();
    // substituição invalida o índice
    store.replaceItemsForSource('s1', [item('b1', 's1', 'B1')]);
    expect(store.findItemById('a1')).toBeUndefined();
    expect(store.findItemById('b1')?.title).toBe('B1');
    // remoção também invalida
    store.removeItemsForSource('s1');
    expect(store.findItemById('b1')).toBeUndefined();
  });

  it('saveSettings mescla em vez de sobrescrever (nitpick 19)', () => {
    const store = makeStore();
    store.saveSettings({ mpvBinaryPath: 'C:/tools/mpv.exe' });
    // uma segunda gravação (mesmo vazia) não pode perder a primeira chave
    store.saveSettings({});
    expect(store.loadSettings().mpvBinaryPath).toBe('C:/tools/mpv.exe');
  });

  it('usa node:sqlite quando disponível (M3)', () => {
    const store = makeStore();
    expect(isSqliteAvailable()).toBe(true);
    expect(existsSync(path.join(store.dir, 'catalog.sqlite'))).toBe(true);
  });

  it('beginSourceReplace + insertItemsBatch substituem a fonte em lotes', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1'), item('a2', 's1', 'A2')]);
    store.beginSourceReplace('s1');
    store.insertItemsBatch('s1', [item('b1', 's1', 'B1')]);
    store.insertItemsBatch('s1', [item('b2', 's1', 'B2')]);
    const items = store.loadItems().filter((i) => i.sourceId === 's1');
    expect(items.map((i) => i.id).sort()).toEqual(['b1', 'b2']);
    expect(store.countItemsForSource('s1')).toBe(2);
  });

  it('queryCatalog filtra, pagina e agrega grupos via SQL', () => {
    const store = makeStore();
    const items: MediaItem[] = [
      { ...item('c1', 's1', 'Canal Um'), groupTitle: 'Notícias' },
      { ...item('c2', 's1', 'Canal Dois'), groupTitle: 'Notícias' },
      { ...item('m1', 's1', 'Filme A'), groupTitle: 'Filmes', category: 'movie' },
      { ...item('n1', 's1', 'Sem Grupo'), groupTitle: '' },
    ];
    store.replaceItemsForSource('s1', items);

    const noticias = store.queryCatalog({ groupTitle: 'notícias', limit: 10, offset: 0 });
    expect(noticias.total).toBe(2);
    expect(noticias.items.map((i) => i.title).sort()).toEqual(['Canal Dois', 'Canal Um']);

    const page = store.queryCatalog({ limit: 2, offset: 2 });
    expect(page.total).toBe(4);
    expect(page.items).toHaveLength(2);

    const search = store.queryCatalog({ search: 'filme a', limit: 10, offset: 0 });
    expect(search.total).toBe(1);

    const semGrupo = store.queryCatalog({ groupTitle: '(Sem grupo)', limit: 10, offset: 0 });
    expect(semGrupo.total).toBe(1);
    expect(semGrupo.items[0]!.title).toBe('Sem Grupo');

    const groups = store.listGroupSummaries();
    const nome = groups.find((g) => g.name === 'Notícias');
    expect(nome?.count).toBe(2);
    expect(groups.find((g) => g.name === '(Sem grupo)')?.count).toBe(1);
  });

  it('queryCatalog recentOnly ordena por histórico e mescla favoritos na página', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('r1', 's1', 'Um'),
      item('r2', 's1', 'Dois'),
      item('r3', 's1', 'Três'),
    ]);
    store.toggleFavorite('r2');
    store.recordWatch('r1', '2026-12-27T10:00:00.000Z');
    store.recordWatch('r3', '2026-12-28T10:00:00.000Z');

    const recent = store.queryCatalog({
      recentOnly: true,
      limit: 10,
      offset: 0,
      favorites: store.loadFavorites(),
      history: new Map(Object.entries(store.loadHistory())),
    });
    expect(recent.total).toBe(2);
    expect(recent.items[0]!.id).toBe('r3');
    expect(recent.items[0]!.lastWatchedAt).toBe('2026-12-28T10:00:00.000Z');
    expect(recent.items[1]!.id).toBe('r1');

    const favorites = store.queryCatalog({
      favoritesOnly: true,
      limit: 10,
      offset: 0,
      favorites: store.loadFavorites(),
    });
    expect(favorites.total).toBe(1);
    expect(favorites.items[0]!.isFavorite).toBe(true);
  });

  it('migra catalog.ndjson legado uma única vez e o renomeia (.migrated)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-store-mig-'));
    dirs.push(dir);
    const ndjson = path.join(dir, 'catalog.ndjson');
    const lines = [item('a1', 's1', 'A1'), item('b1', 's1', 'B1')].map((i) => JSON.stringify(i));
    lines.push('linha-corrompida{{{');
    writeFileSync(ndjson, `${lines.join('\n')}\n`, 'utf8');

    const store = new Store(dir);
    stores.push(store);
    const items = store.loadItems();
    expect(items).toHaveLength(2); // linha corrompida ignorada, mesma tolerância do legado
    expect(existsSync(ndjson)).toBe(false);
    expect(existsSync(`${ndjson}.migrated`)).toBe(true);

    // Idempotência: reabrir não migra de novo nem perde itens.
    const reopened = new Store(dir);
    stores.push(reopened);
    expect(reopened.loadItems()).toHaveLength(2);
  });
});

describe('índices compostos do catálogo (t_aa0671a5)', () => {
  async function indexSqlByName(dbPath: string): Promise<Map<string, string>> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'items'")
        .all() as { name: string; sql: string }[];
      return new Map(rows.map((row) => [row.name, row.sql]));
    } finally {
      db.close();
    }
  }

  it('banco novo cria os dois compostos e não cria o idx_items_category redundante', async () => {
    const store = makeStore();
    const indexes = await indexSqlByName(path.join(store.dir, 'catalog.sqlite'));
    expect(indexes.get('idx_items_category_title')).toMatch(/category\s*,\s*title/i);
    expect(indexes.get('idx_items_category_group_title')).toMatch(
      /category\s*,\s*group_title\s*,\s*title/i,
    );
    expect(indexes.has('idx_items_category')).toBe(false);
    // índices single-column existentes permanecem
    expect(indexes.has('idx_items_source')).toBe(true);
    expect(indexes.has('idx_items_group')).toBe(true);
    expect(indexes.has('idx_items_title')).toBe(true);
  });

  it('banco existente migra no primeiro boot: ganha os compostos, perde o redundante, dados intactos', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-store-idx-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'catalog.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(
      `CREATE TABLE items (
         id TEXT PRIMARY KEY,
         source_id TEXT NOT NULL,
         title TEXT NOT NULL,
         group_title TEXT NOT NULL DEFAULT '',
         category TEXT NOT NULL,
         stream_url TEXT NOT NULL,
         payload_json TEXT NOT NULL
       );
       CREATE INDEX idx_items_source ON items(source_id);
       CREATE INDEX idx_items_category ON items(category);
       CREATE INDEX idx_items_group ON items(group_title);
       CREATE INDEX idx_items_title ON items(title);`,
    );
    const legacy = item('old1', 's1', 'Canal Antigo');
    db.prepare(
      'INSERT INTO items (id, source_id, title, group_title, category, stream_url, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      legacy.id,
      legacy.sourceId,
      legacy.title,
      legacy.groupTitle,
      legacy.category,
      legacy.streamUrl,
      JSON.stringify(legacy),
    );
    db.close();

    const store = new Store(dir);
    stores.push(store);
    const indexes = await indexSqlByName(dbPath);
    expect(indexes.has('idx_items_category_title')).toBe(true);
    expect(indexes.has('idx_items_category_group_title')).toBe(true);
    expect(indexes.has('idx_items_category')).toBe(false);
    expect(store.loadItems()).toHaveLength(1);

    // Idempotência: reabrir não falha nem perde itens.
    const reopened = new Store(dir);
    stores.push(reopened);
    expect(reopened.loadItems()).toHaveLength(1);
    const indexesAgain = await indexSqlByName(dbPath);
    expect(indexesAgain.has('idx_items_category_title')).toBe(true);
    expect(indexesAgain.has('idx_items_category')).toBe(false);
  });

  it('planos reais do Store: paginação por categoria usa idx_items_category_title sem TEMP B-TREE; GROUP BY usa o composto de grupo', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    // Captura o SQL real preparado pelo Store (sem copiar SQL à mão no teste).
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare');
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('p1', 's1', 'Canal Um'),
      item('p2', 's1', 'Canal Dois'),
      { ...item('p3', 's1', 'Filme A'), category: 'movie' },
    ]);
    spy.mock.calls.length = 0; // descarta o prepare do replaceItemsForSource
    store.queryCatalog({ category: 'live', limit: 100, offset: 0, excludeSourceIds: ['off'] });
    store.listGroupSummaries('live');
    const prepared = spy.mock.calls.map(([sql]) => sql as string);
    spy.mockRestore();

    const pageSql = prepared.find(
      (sql) => sql.includes('SELECT i.payload_json') && sql.includes('ORDER BY i.title'),
    );
    const groupSql = prepared.find((sql) => sql.includes('GROUP BY i.group_title'));
    expect(pageSql).toBeDefined();
    expect(groupSql).toBeDefined();

    const db = new DatabaseSync(path.join(store.dir, 'catalog.sqlite'));
    try {
      const pagePlan = db
        .prepare(`EXPLAIN QUERY PLAN ${pageSql}`)
        .all('live', 'off', 100, 0) as { detail: string }[];
      const pageDetail = pagePlan.map((row) => row.detail).join(' | ');
      expect(pageDetail).toContain('idx_items_category_title');
      expect(pageDetail).not.toContain('TEMP B-TREE');

      const groupPlan = db
        .prepare(`EXPLAIN QUERY PLAN ${groupSql}`)
        .all('live') as { detail: string }[];
      const groupDetail = groupPlan.map((row) => row.detail).join(' | ');
      expect(groupDetail).toContain('idx_items_category_group_title');
      expect(groupDetail).not.toContain('TEMP B-TREE');
    } finally {
      db.close();
    }
  });
});