import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaItem } from '@m3udeck/contracts';
import { Store } from './store.js';

const dirs: string[] = [];
const stores: Store[] = [];

function makeStore(): Store {
  const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-'));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  return store;
}

function item(
  id: string,
  sourceId: string,
  title: string,
  extra: Partial<MediaItem> = {},
): MediaItem {
  return {
    id,
    sourceId,
    title,
    streamUrl: `https://stream.example/${id}.m3u8`,
    category: 'live',
    groupTitle: 'Grupo',
    isFavorite: false,
    ...extra,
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

describe('busca FTS5 (unicode61 remove_diacritics) — semântica do antigo LIKE', () => {
  it('casa substring em título, grupo, tvgName e tvgId, case-insensitive', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('a1', 's1', 'Canal HBO 2', {
        groupTitle: 'Filmes',
        tvgName: 'HBO HD',
        tvgId: 'hbo.id',
      }),
      item('a2', 's1', 'Cultura', { groupTitle: 'Notícias' }),
      item('a3', 's1', 'Telecine Premium', {
        groupTitle: 'Filmes',
        tvgName: 'Telecine 1',
      }),
    ]);

    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    // Case-insensitive (o antigo needle era lower() + LIKE '%…%').
    expect(store.queryCatalog({ search: 'HBO', limit: 10, offset: 0 }).total).toBe(1);
    // Prefixo de token em outro campo: 'film' casa o grupo 'Filmes' (2 itens).
    expect(store.queryCatalog({ search: 'film', limit: 10, offset: 0 }).total).toBe(2);
    // Título + tvgName do mesmo item: uma linha só aparece uma vez.
    expect(store.queryCatalog({ search: 'telecine', limit: 10, offset: 0 }).total).toBe(1);
    // tvgId: 'hbo.id' tokeniza em hbo + id; o par de prefixos casa apenas a1.
    expect(store.queryCatalog({ search: 'hbo.id', limit: 10, offset: 0 }).total).toBe(1);
    // Termo sem correspondência.
    expect(store.queryCatalog({ search: 'xyzabc', limit: 10, offset: 0 }).total).toBe(0);
  });

  it('combina busca com filtro de categoria e exclui fontes desabilitadas', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('m1', 's1', 'Filme Alpha', { category: 'movie', groupTitle: 'Ação' }),
      item('m2', 's1', 'Filme Beta', { category: 'movie', groupTitle: 'Drama' }),
      item('l1', 's1', 'Canal Alpha', { category: 'live', groupTitle: 'Geral' }),
    ]);
    store.replaceItemsForSource('s2', [
      item('m3', 's2', 'Filme Gama', { category: 'movie', groupTitle: 'Ação' }),
    ]);

    const filtered = store.queryCatalog({
      search: 'alpha',
      category: 'movie',
      limit: 10,
      offset: 0,
    });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0]!.id).toBe('m1');

    const excluded = store.queryCatalog({
      search: 'alpha',
      excludeSourceIds: ['s2'],
      limit: 10,
      offset: 0,
    });
    expect(excluded.total).toBe(2);
  });

  it('needle curto (1-2 caracteres) casa via prefixo FTS', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('a1', 's1', 'Canal HBO 2'),
      item('a2', 's1', 'Outro Canal'),
    ]);
    expect(store.queryCatalog({ search: 'hb', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'ca', limit: 10, offset: 0 }).total).toBe(2);
  });

  it('needle sem palavra tokenizável cai no LIKE e ainda casa substring', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('a1', 's1', 'Canal !! HD'),
      item('a2', 's1', 'Canal Normal'),
    ]);
    // '!!' não tokeniza (pontuação): o caminho LIKE '%!!%' assume.
    expect(store.queryCatalog({ search: '!!', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: '!!', limit: 10, offset: 0 }).items[0]!.id).toBe('a1');
  });

  it('aspas no termo são escapadas sem quebrar a consulta', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('a1', 's1', 'Canal "Hoje"'),
      item('a2', 's1', 'Canal Amanhã'),
    ]);
    expect(store.queryCatalog({ search: 'hoje', limit: 10, offset: 0 }).total).toBe(1);
    // Aspa solta no termo: vira literal do tokenizer, não erro de sintaxe.
    expect(store.queryCatalog({ search: '"hoje', limit: 10, offset: 0 }).total).toBe(1);
  });

  it('remove_diacritics: busca com e sem acento casa o mesmo grupo', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [
      item('a1', 's1', 'Jornal da Noite', { groupTitle: 'Notícias' }),
      item('a2', 's1', 'Variedades', { groupTitle: 'Diversos' }),
    ]);
    expect(store.queryCatalog({ search: 'noticias', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'notícias', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'diversos', limit: 10, offset: 0 }).total).toBe(1);
  });

  it('triggers mantêm o índice sincronizado em replace/remove', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'Canal Um')]);
    expect(store.queryCatalog({ search: 'um', limit: 10, offset: 0 }).total).toBe(1);

    // Re-sincronização da fonte: o título antigo sai do índice.
    store.replaceItemsForSource('s1', [item('a1', 's1', 'Canal Dois')]);
    expect(store.queryCatalog({ search: 'um', limit: 10, offset: 0 }).total).toBe(0);
    expect(store.queryCatalog({ search: 'dois', limit: 10, offset: 0 }).total).toBe(1);

    store.removeItemsForSource('s1');
    expect(store.queryCatalog({ search: 'dois', limit: 10, offset: 0 }).total).toBe(0);
  });

  it('o plano de consulta da busca usa items_fts, sem full scan de items', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'Canal Um')]);
    const db = new DatabaseSync(path.join(store.dir, 'catalog.sqlite'));
    try {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT i.payload_json FROM items i JOIN items_fts f ON f.rowid = i.rowid
           WHERE items_fts MATCH ? ORDER BY i.title LIMIT ? OFFSET ?`,
        )
        .all('"um"*', 10, 0) as { detail: string }[];
      const detail = plan.map((row) => row.detail).join(' | ');
      // A busca é dirigida pelo índice FTS (SCAN ... VIRTUAL TABLE), não por
      // full scan de items.
      expect(detail).toContain('VIRTUAL TABLE');
    } finally {
      db.close();
    }
  });
});

describe('migração v0 → v1 (banco antigo na versão anterior)', () => {
  /** Cria um catalog.sqlite no formato v0 (v0.1.x): sem colunas tvg, user_version 0. */
  function makeLegacyDb(dir: string, items: MediaItem[]): void {
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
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
         CREATE INDEX idx_items_group ON items(group_title);
         CREATE INDEX idx_items_title ON items(title);`,
      );
      const stmt = db.prepare(
        'INSERT INTO items (id, source_id, title, group_title, category, stream_url, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of items) {
        stmt.run(
          item.id,
          item.sourceId,
          item.title,
          item.groupTitle,
          item.category,
          item.streamUrl,
          JSON.stringify(item),
        );
      }
    } finally {
      db.close();
    }
  }

  function pragma(dir: string, sql: string): unknown[] {
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }

  it('banco v0 ganha colunas tvg + FTS no primeiro boot, com backfill e busca funcionando', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-mig-'));
    dirs.push(dir);
    makeLegacyDb(dir, [
      item('old1', 's1', 'Canal HBO 2', {
        groupTitle: 'Filmes',
        tvgName: 'HBO HD',
        tvgId: 'hbo.id',
      }),
      item('old2', 's1', 'Cultura', { groupTitle: 'Notícias' }),
    ]);

    const store = new Store(dir);
    stores.push(store);

    // Colunas dedicadas criadas e backfill a partir do payload_json.
    const columns = pragma(dir, 'PRAGMA table_info(items)') as { name: string }[];
    const names = new Set(columns.map((column) => column.name));
    expect(names.has('tvg_name')).toBe(true);
    expect(names.has('tvg_id')).toBe(true);
    const tvgs = pragma(
      dir,
      `SELECT tvg_name, tvg_id FROM items WHERE id = 'old1'`,
    )[0] as { tvg_name: string; tvg_id: string };
    expect(tvgs.tvg_name).toBe('HBO HD');
    expect(tvgs.tvg_id).toBe('hbo.id');
    const tvgs2 = pragma(
      dir,
      `SELECT tvg_name, tvg_id FROM items WHERE id = 'old2'`,
    )[0] as { tvg_name: string; tvg_id: string };
    expect(tvgs2.tvg_name).toBe('');
    expect(tvgs2.tvg_id).toBe('');

    // Versionamento: user_version avançou para a versão atual.
    const version = pragma(dir, 'PRAGMA user_version')[0] as { user_version: number };
    expect(version.user_version).toBe(1);

    // Dados intactos e busca via FTS já sobre as linhas migradas (rebuild).
    expect(store.loadItems()).toHaveLength(2);
    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'cultura', limit: 10, offset: 0 }).total).toBe(1);

    // Idempotência: reabrir não re-migra nem perde nada.
    const reopened = new Store(dir);
    stores.push(reopened);
    expect(reopened.loadItems()).toHaveLength(2);
    expect(reopened.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    const versionAgain = pragma(dir, 'PRAGMA user_version')[0] as { user_version: number };
    expect(versionAgain.user_version).toBe(1);
  });

  it('banco v0 novo após migração: inserts posteriores alimentam título e tvg nas colunas', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-mig2-'));
    dirs.push(dir);
    makeLegacyDb(dir, [item('old1', 's1', 'Canal Antigo')]);

    const store = new Store(dir);
    stores.push(store);
    store.replaceItemsForSource('s2', [
      item('new1', 's2', 'Canal Novo', { tvgName: 'Novo HD', tvgId: 'novo.id' }),
    ]);
    expect(store.queryCatalog({ search: 'novo', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'antigo', limit: 10, offset: 0 }).total).toBe(1);
  });

  it('estado interrompido: tabela+triggers FTS sem rebuild sobre banco v0 é reparado na migração', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-int-'));
    dirs.push(dir);
    makeLegacyDb(dir, [
      item('old1', 's1', 'Canal HBO 2', {
        groupTitle: 'Filmes',
        tvgName: 'HBO HD',
        tvgId: 'hbo.id',
      }),
      item('old2', 's1', 'Cultura', { groupTitle: 'Notícias' }),
    ]);
    // Simula um boot antigo que gravou colunas + tabela + triggers mas foi
    // morto antes do rebuild: user_version fica 0 e items_fts nasce vazio.
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      db.exec(
        `ALTER TABLE items ADD COLUMN tvg_name TEXT NOT NULL DEFAULT '';
         ALTER TABLE items ADD COLUMN tvg_id TEXT NOT NULL DEFAULT '';
         CREATE VIRTUAL TABLE items_fts USING fts5(
           title, group_title, tvg_name, tvg_id,
           content='items', content_rowid='rowid',
           tokenize='unicode61 remove_diacritics 2'
         );
         CREATE TRIGGER items_fts_ai AFTER INSERT ON items BEGIN
           INSERT INTO items_fts(rowid, title, group_title, tvg_name, tvg_id)
           VALUES (new.rowid, new.title, new.group_title, new.tvg_name, new.tvg_id);
         END;`,
      );
    } finally {
      db.close();
    }

    const store = new Store(dir);
    stores.push(store);
    // A migração repara: o rebuild repõe o índice e a busca volta a funcionar.
    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'cultura', limit: 10, offset: 0 }).total).toBe(1);
    const version = pragma(dir, 'PRAGMA user_version')[0] as { user_version: number };
    expect(version.user_version).toBe(1);
  });

  it('crash no meio da migração transacional não deixa estado parcial (rollback e refaz no boot seguinte)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-crash-'));
    dirs.push(dir);
    makeLegacyDb(dir, [item('old1', 's1', 'Canal HBO 2', { tvgName: 'HBO HD', tvgId: 'hbo.id' })]);
    // Boot1: inicia a migração numa transação e é morto antes do COMMIT
    // (simula crash no meio do rebuild). Fechar sem COMMIT desfaz tudo.
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      db.exec('BEGIN');
      db.exec(`ALTER TABLE items ADD COLUMN tvg_name TEXT NOT NULL DEFAULT ''`);
      db.exec(`ALTER TABLE items ADD COLUMN tvg_id TEXT NOT NULL DEFAULT ''`);
      db.exec(
        `UPDATE items SET
           tvg_name = COALESCE(json_extract(payload_json, '$.tvgName'), ''),
           tvg_id = COALESCE(json_extract(payload_json, '$.tvgId'), '')`,
      );
      db.exec(
        `CREATE VIRTUAL TABLE items_fts USING fts5(
           title, group_title, tvg_name, tvg_id,
           content='items', content_rowid='rowid',
           tokenize='unicode61 remove_diacritics 2'
         )`,
      );
      // crash aqui: nada é commitado.
    } finally {
      db.close(); // rollback da transação aberta
    }
    // Estado pós-crash: nada da migração sobreviveu.
    const columns = pragma(dir, 'PRAGMA table_info(items)') as { name: string }[];
    const names = new Set(columns.map((column) => column.name));
    expect(names.has('tvg_name')).toBe(false);
    const ftsTable = pragma(
      dir,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'`,
    );
    expect(ftsTable).toHaveLength(0);

    // Boot2: a migração refaz do zero e a busca funciona.
    const store = new Store(dir);
    stores.push(store);
    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    const version = pragma(dir, 'PRAGMA user_version')[0] as { user_version: number };
    expect(version.user_version).toBe(1);
  });
});

describe('ensureFts — estado interrompido em banco v1 nunca fica vazio para sempre', () => {
  /** Cria um catalog.sqlite já em v1 (colunas tvg + user_version 1) com itens. */
  function makeV1Db(dir: string, items: MediaItem[]): void {
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      db.exec(
        `CREATE TABLE items (
           id TEXT PRIMARY KEY,
           source_id TEXT NOT NULL,
           title TEXT NOT NULL,
           group_title TEXT NOT NULL DEFAULT '',
           category TEXT NOT NULL,
           stream_url TEXT NOT NULL,
           tvg_name TEXT NOT NULL DEFAULT '',
           tvg_id TEXT NOT NULL DEFAULT '',
           payload_json TEXT NOT NULL
         );
         PRAGMA user_version = 1;`,
      );
      const stmt = db.prepare(
        'INSERT INTO items (id, source_id, title, group_title, category, stream_url, tvg_name, tvg_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of items) {
        stmt.run(
          item.id,
          item.sourceId,
          item.title,
          item.groupTitle,
          item.category,
          item.streamUrl,
          item.tvgName ?? '',
          item.tvgId ?? '',
          JSON.stringify(item),
        );
      }
    } finally {
      db.close();
    }
  }

  function pragma(dir: string, sql: string): unknown[] {
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  }

  const FTS_TABLE_SQL = `CREATE VIRTUAL TABLE items_fts USING fts5(
    title, group_title, tvg_name, tvg_id,
    content='items', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  )`;
  const TRIGGER_AI_SQL = `CREATE TRIGGER items_fts_ai AFTER INSERT ON items BEGIN
    INSERT INTO items_fts(rowid, title, group_title, tvg_name, tvg_id)
    VALUES (new.rowid, new.title, new.group_title, new.tvg_name, new.tvg_id);
  END`;
  const TRIGGER_AD_SQL = `CREATE TRIGGER items_fts_ad AFTER DELETE ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, title, group_title, tvg_name, tvg_id)
    VALUES ('delete', old.rowid, old.title, old.group_title, old.tvg_name, old.tvg_id);
  END`;
  const TRIGGER_AU_SQL = `CREATE TRIGGER items_fts_au AFTER UPDATE OF title, group_title, tvg_name, tvg_id ON items BEGIN
    INSERT INTO items_fts(items_fts, rowid, title, group_title, tvg_name, tvg_id)
    VALUES ('delete', old.rowid, old.title, old.group_title, old.tvg_name, old.tvg_id);
    INSERT INTO items_fts(rowid, title, group_title, tvg_name, tvg_id)
    VALUES (new.rowid, new.title, new.group_title, new.tvg_name, new.tvg_id);
  END`;

  it('tabela+triggers sem rebuild sobre banco v1 é reparado: rebuild por contagem no boot seguinte', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-v1int-'));
    dirs.push(dir);
    makeV1Db(dir, [
      item('old1', 's1', 'Canal HBO 2', {
        groupTitle: 'Filmes',
        tvgName: 'HBO HD',
        tvgId: 'hbo.id',
      }),
      item('old2', 's1', 'Cultura', { groupTitle: 'Notícias' }),
    ]);
    // Boot antigo gravou tabela + os três triggers mas foi morto antes do
    // rebuild: items_fts nasce vazio com linhas em items.
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      db.exec(`${FTS_TABLE_SQL}; ${TRIGGER_AI_SQL}; ${TRIGGER_AD_SQL}; ${TRIGGER_AU_SQL}`);
    } finally {
      db.close();
    }

    const store = new Store(dir);
    stores.push(store);
    // A contagem (2 itens × 0 documentos) decide o rebuild dentro da
    // transação: a busca é reparada sem re-sincronizar as fontes.
    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    expect(store.queryCatalog({ search: 'cultura', limit: 10, offset: 0 }).total).toBe(1);
    // Índice em sincronia: nenhum rebuild desnecessário no boot seguinte.
    const reopened = new Store(dir);
    stores.push(reopened);
    expect(reopened.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
  });

  it('crash no meio dos triggers (só items_fts_ai gravado) é reparado: faltantes recriados e rebuild', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-fts-v1trig-'));
    dirs.push(dir);
    makeV1Db(dir, [item('old1', 's1', 'Canal HBO 2', { tvgName: 'HBO HD', tvgId: 'hbo.id' })]);
    // Crash no meio de FTS_TRIGGERS: só o trigger de insert sobreviveu.
    const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
    try {
      db.exec(`${FTS_TABLE_SQL}; ${TRIGGER_AI_SQL}`);
    } finally {
      db.close();
    }

    const store = new Store(dir);
    stores.push(store);
    expect(store.queryCatalog({ search: 'hbo', limit: 10, offset: 0 }).total).toBe(1);
    // Os três triggers voltaram (IF NOT EXISTS recria ad/au faltantes).
    const triggers = pragma(
      dir,
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'items_fts_%' ORDER BY name`,
    ) as { name: string }[];
    expect(triggers.map((trigger) => trigger.name)).toEqual([
      'items_fts_ad',
      'items_fts_ai',
      'items_fts_au',
    ]);
  });

  it('INSERT OR REPLACE com id repetido não deixa órfã no índice (recursive_triggers)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'Canal Um')]);
    expect(store.queryCatalog({ search: 'um', limit: 10, offset: 0 }).total).toBe(1);
    // Mesmo id reinstaurado sob outra fonte sem delete prévio: o REPLACE puro
    // só dispara o trigger de delete com recursive_triggers ligado.
    store.replaceItemsForSource('s2', [item('a1', 's2', 'Canal Dois')]);
    expect(store.queryCatalog({ search: 'um', limit: 10, offset: 0 }).total).toBe(0);
    expect(store.queryCatalog({ search: 'dois', limit: 10, offset: 0 }).total).toBe(1);
    // Índice em sincronia com items: nenhuma órfã conta no caminho ftsOnly.
    const db = new DatabaseSync(path.join(store.dir, 'catalog.sqlite'));
    try {
      const itemCount = db.prepare('SELECT count(*) AS n FROM items').get() as { n: number };
      const docCount = db
        .prepare('SELECT count(*) AS n FROM items_fts_docsize')
        .get() as { n: number };
      expect(docCount.n).toBe(itemCount.n);
    } finally {
      db.close();
    }
  });
});