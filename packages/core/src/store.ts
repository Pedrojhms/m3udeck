import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  GatewaySettings,
  GroupSummary,
  MediaCategory,
  MediaItem,
  PlaylistSource,
} from '@m3udeck/contracts';

/**
 * `node:sqlite` nativo (Node 22.5+ / Electron 45). Validado no bootstrap em
 * `main.ts`; quando indisponível, o Store cai no modo NDJSON legado (mesma
 * API, leitura/escrita em streaming por linhas) — fallback documentado no
 * handoff M3.
 */
let sqliteModule: typeof import('node:sqlite') | null = null;
try {
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

export function isSqliteAvailable(): boolean {
  return sqliteModule !== null;
}

export interface HistoryRecord {
  lastWatchedAt: string;
  lastPositionSec?: number;
}

export interface PlayerSettings {
  mpvBinaryPath?: string | null;
  /** Configuração do gateway/BFF local (ADR-004 §2); ausente = off por padrão. */
  gateway?: GatewaySettings;
}

/** Filtro já preparado para a consulta SQL de catálogo (montado pelo CatalogService). */
export interface CatalogQueryFilter {
  category?: MediaCategory;
  sourceId?: string;
  /** Igualdade exata + fallback case-insensitive (ASCII); o rótulo '(Sem grupo)' casa group_title vazio. */
  groupTitle?: string;
  /** Substring sobre título/grupo/tvgName/tvgId via FTS5 (unicode61) quando disponível; LIKE nas colunas dedicadas como fallback. */
  search?: string;
  /** Fontes desabilitadas (enabled: false) — excluídas de query e listGroups. */
  excludeSourceIds?: readonly string[];
  favoritesOnly?: boolean;
  favorites?: ReadonlySet<string>;
  recentOnly?: boolean;
  history?: ReadonlyMap<string, HistoryRecord>;
  limit: number;
  offset: number;
}

function atomicWrite(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, 'utf8');
  renameSync(tmp, file);
}

function escapeLike(needle: string): string {
  return needle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Itera as linhas de um arquivo NDJSON em streaming síncrono (buffer fixo de
 * 64 KB), sem materializar o arquivo inteiro. StringDecoder cuida de
 * caracteres multi-byte divididos entre os chunks.
 */
function forEachNdjsonLine(file: string, onLine: (line: string) => void): void {
  const fd = openSync(file, 'r');
  try {
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.alloc(64 * 1024);
    let pending = '';
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        onLine(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf('\n');
      }
    }
    pending += decoder.end();
    if (pending.length > 0) onLine(pending);
  } finally {
    closeSync(fd);
  }
}

/** Acumula linhas e as grava em blocos (~1 MB) para evitar syscall por linha. `pendingBytes` soma unidades UTF-16 (aproximação de bytes, não medida exata). */
class LineBatchWriter {
  private pending: string[] = [];
  private pendingBytes = 0;

  constructor(
    private readonly fd: number,
    private readonly flushAtBytes = 1024 * 1024,
  ) {}

  write(line: string): void {
    this.pending.push(line);
    this.pendingBytes += line.length + 1;
    if (this.pendingBytes >= this.flushAtBytes) this.flush();
  }

  flush(): void {
    if (this.pending.length === 0) return;
    writeSync(this.fd, `${this.pending.join('\n')}\n`);
    this.pending = [];
    this.pendingBytes = 0;
  }

  close(): void {
    this.flush();
  }
}

/**
 * Versionamento de schema (PRAGMA user_version):
 * - v0 (v0.1.x): tabela `items` sem colunas tvg, sem FTS.
 * - v1: colunas dedicadas `tvg_name`/`tvg_id` (preenchem o índice de busca sem
 *   json_extract por linha) + tabela FTS5 external-content `items_fts`
 *   (unicode61 + remove_diacritics 2: tokenização com remoção de acentos,
 *   mesma família de comparação do LIKE antigo sobre título/grupo/tvgName/tvgId)
 *   sincronizada por triggers.
 * Bancos existentes migram de forma idempotente no primeiro boot (user_version
 * < SCHEMA_VERSION); bancos novos nascem já em SCHEMA_VERSION.
 */
const SCHEMA_VERSION = 1;

const ITEMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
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
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id);
CREATE INDEX IF NOT EXISTS idx_items_group ON items(group_title);
CREATE INDEX IF NOT EXISTS idx_items_title ON items(title);
-- Índices compostos para catálogo 300k+ (t_aa0671a5): (category, title) atende
-- filtro de categoria + ordenação por título de queryCatalog sem ordenar a
-- categoria inteira (LIMIT para cedo na ordem do índice);
-- (category, group_title, title) faz o GROUP BY de listGroupSummaries fluir do
-- índice. CREATE INDEX IF NOT EXISTS roda a cada boot: bancos existentes
-- migram sozinhos no primeiro boot após o upgrade.
CREATE INDEX IF NOT EXISTS idx_items_category_title ON items(category, title);
CREATE INDEX IF NOT EXISTS idx_items_category_group_title ON items(category, group_title, title);
-- idx_items_category é prefixo estrito dos dois compostos (redundante): removido
-- de forma idempotente para não pesar o INSERT do sync.
DROP INDEX IF EXISTS idx_items_category;
`;

/**
 * FTS5 external-content sobre `items` (content_rowid = rowid da tabela). O
 * tokenizer unicode61 com remove_diacritics 2 indexa tokens alfanuméricos sem
 * acentos (case-insensitive); a consulta casa cada palavra do termo como prefixo
 * (`"palavra"*`), preservando a semântica de substring do antigo LIKE '%…%'
 * nos limites de token. Needles sem palavra tokenizável (ou SQLite sem FTS5)
 * caem no caminho LIKE (ver buildCatalogWhere).
 */
const FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, group_title, tvg_name, tvg_id,
  content='items', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
`;

/** Triggers de sincronização: INSERT OR REPLACE dispara delete+insert; o UPDATE só reindexa quando uma coluna FTS muda. */
const FTS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS items_fts_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, group_title, tvg_name, tvg_id)
  VALUES (new.rowid, new.title, new.group_title, new.tvg_name, new.tvg_id);
END;
CREATE TRIGGER IF NOT EXISTS items_fts_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, group_title, tvg_name, tvg_id)
  VALUES ('delete', old.rowid, old.title, old.group_title, old.tvg_name, old.tvg_id);
END;
CREATE TRIGGER IF NOT EXISTS items_fts_au AFTER UPDATE OF title, group_title, tvg_name, tvg_id ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, group_title, tvg_name, tvg_id)
  VALUES ('delete', old.rowid, old.title, old.group_title, old.tvg_name, old.tvg_id);
  INSERT INTO items_fts(rowid, title, group_title, tvg_name, tvg_id)
  VALUES (new.rowid, new.title, new.group_title, new.tvg_name, new.tvg_id);
END;
`;

/**
 * Persistência estruturada em diretório configurável (ADR-002):
 * fontes, catálogo (SQLite indexado via `node:sqlite`, com fallback NDJSON),
 * favoritos, histórico e settings do player.
 * Em runtime usa `app.getPath('userData')`; em testes, `os.tmpdir()` isolado.
 */
export class Store {
  readonly dir: string;
  private readonly sourcesFile: string;
  private readonly catalogFile: string;
  private readonly catalogDbFile: string;
  private readonly favoritesFile: string;
  private readonly historyFile: string;
  private readonly settingsFile: string;
  private readonly db: DatabaseSync | null;
  /** Falso quando o SQLite embarcado não tem FTS5: busca cai no caminho LIKE. */
  private ftsEnabled = false;
  /** Sonda de FTS5 memoizada por instância (ver fts5Available). */
  private fts5Probe: boolean | undefined;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.sourcesFile = path.join(dir, 'sources.json');
    this.catalogFile = path.join(dir, 'catalog.ndjson');
    this.catalogDbFile = path.join(dir, 'catalog.sqlite');
    this.favoritesFile = path.join(dir, 'favorites.json');
    this.historyFile = path.join(dir, 'history.json');
    this.settingsFile = path.join(dir, 'settings.json');

    if (sqliteModule !== null) {
      const freshDb = !existsSync(this.catalogDbFile);
      this.db = new sqliteModule.DatabaseSync(this.catalogDbFile);
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      // INSERT OR REPLACE só dispara o trigger de DELETE com recursive_triggers
      // ligado: sem isso, ids reinseridos sem delete prévio (ex.: NDJSON legado
      // com ids repetidos) deixam órfãs no índice — e o caminho ftsOnly conta
      // direto no índice, sem o join de volta a items descartar as órfãs.
      this.db.exec('PRAGMA recursive_triggers = ON;');
      this.ensureSchema();
      // Migração one-time e idempotente do NDJSON legado (só em banco novo).
      if (freshDb && existsSync(this.catalogFile)) {
        this.migrateNdjsonToSqlite();
      }
    } else {
      this.db = null;
    }
  }

  /**
   * Aplica o schema de forma idempotente e roda a migração versionada
   * (PRAGMA user_version): bancos v0 ganham as colunas tvg dedicadas + índice
   * FTS5 no primeiro boot; bancos novos nascem em SCHEMA_VERSION.
   */
  private ensureSchema(): void {
    const db = this.db!;
    db.exec(ITEMS_SCHEMA);
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = row?.user_version ?? 0;
    if (version < SCHEMA_VERSION) {
      this.migrateFromV0();
    }
    this.ensureFts();
  }

  /**
   * v0 → v1: colunas dedicadas tvg_name/tvg_id + backfill do payload_json +
   * índice FTS5 (tabela, triggers e rebuild). Tudo numa transação única: um
   * crash no meio do rebuild (segundos em 300k+ linhas) desfaz a migração
   * inteira — no boot seguinte o user_version ainda é 0 e o processo recomeça
   * do zero, então items_fts nunca fica vazio para sempre. Idempotente: os
   * guards de coluna e os IF NOT EXISTS toleram um estado parcialmente
   * aplicado (ex.: tabela+triggers gravados por um build antigo sem a
   * transação) — o rebuild sempre roda na migração e repara esse caso.
   */
  private migrateFromV0(): void {
    const db = this.db!;
    const hasFts5 = this.fts5Available();
    db.exec('BEGIN');
    try {
      const columns = db.prepare('PRAGMA table_info(items)').all() as { name: string }[];
      const names = new Set(columns.map((column) => column.name));
      if (!names.has('tvg_name')) {
        db.exec(`ALTER TABLE items ADD COLUMN tvg_name TEXT NOT NULL DEFAULT ''`);
      }
      if (!names.has('tvg_id')) {
        db.exec(`ALTER TABLE items ADD COLUMN tvg_id TEXT NOT NULL DEFAULT ''`);
      }
      db.exec(
        `UPDATE items SET
           tvg_name = COALESCE(json_extract(payload_json, '$.tvgName'), ''),
           tvg_id = COALESCE(json_extract(payload_json, '$.tvgId'), '')`,
      );
      if (hasFts5) {
        db.exec(FTS_SCHEMA);
        db.exec(FTS_TRIGGERS);
        db.exec(`INSERT INTO items_fts(items_fts) VALUES ('rebuild')`);
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ROLLBACK pode lançar "no transaction is active" sobre
        // SQLITE_FULL/IOERR e mascarar o erro original; o estado volta ao
        // pré-migração de qualquer forma.
      }
      throw error;
    }
  }

  /**
   * Sonda se o SQLite embarcado tem FTS5 (cria e derruba uma tabela virtual
   * temporária). Memoizada por instância: ensureSchema chama migrateFromV0 e
   * ensureFts no mesmo boot — sem cache a sonda rodaria duas vezes. O banco é
   * aberto uma única vez no construtor (e nunca reaberto), então o resultado
   * é estável para toda a vida da instância.
   */
  private fts5Available(): boolean {
    if (this.fts5Probe === undefined) {
      try {
        this.db!.exec(`CREATE VIRTUAL TABLE temp.fts5_probe USING fts5(probe)`);
        this.db!.exec('DROP TABLE temp.fts5_probe');
        this.fts5Probe = true;
      } catch {
        this.fts5Probe = false;
      }
    }
    return this.fts5Probe;
  }

  /**
   * Garante items_fts + triggers num banco já em SCHEMA_VERSION. Toda a criação
   * roda numa transação única (mesma classe do migrateFromV0): um crash no meio
   * do rebuild desfaz tabela+triggers+rebuild e o boot seguinte recomeça do
   * zero. O rebuild é decidido por criação (a tabela ou qualquer um dos três
   * triggers faltando) ou por contagem (linhas em items ≠ documentos em
   * items_fts_docsize) — assim o estado interrompido "tabela+triggers gravados
   * sem rebuild" (banco v1 de um build antigo sem transação, ou crash na
   * recriação) é reparado no boot seguinte, e items_fts nunca fica vazio para
   * sempre. SQLite sem FTS5 deixa ftsEnabled false — busca segue no caminho
   * LIKE — e a tabela/triggers residuais são removidos para as escritas não
   * falharem sobre um índice órfão.
   */
  private ensureFts(): void {
    const db = this.db!;
    if (!this.fts5Available()) {
      try {
        db.exec(
          `DROP TRIGGER IF EXISTS items_fts_ai;
           DROP TRIGGER IF EXISTS items_fts_ad;
           DROP TRIGGER IF EXISTS items_fts_au;
           DROP TABLE IF EXISTS items_fts;`,
        );
      } catch {
        // sem o módulo FTS5 o DROP da tabela virtual pode falhar; a busca já
        // caiu no caminho LIKE e as escritas voltam quando o módulo voltar.
      }
      this.ftsEnabled = false;
      return;
    }
    const tableExisted =
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'items_fts'`)
        .get() !== undefined;
    // Os três triggers, não só o ai: crash no meio de FTS_TRIGGERS deixaria
    // ad/au faltando sem rebuild.
    const triggerRow = db
      .prepare(
        `SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'
         AND name IN ('items_fts_ai', 'items_fts_ad', 'items_fts_au')`,
      )
      .get() as { n: number };
    // Rebuild quando a tabela ou algum trigger foi criado agora, ou quando o
    // índice está dessincronizado das linhas (estado interrompido: tabela+
    // triggers gravados, rebuild nunca completou — índice vazio ou parcial).
    let needsRebuild = !tableExisted || triggerRow.n < 3;
    if (!needsRebuild) {
      const itemCount = db.prepare('SELECT count(*) AS n FROM items').get() as { n: number };
      const docCount = db
        .prepare('SELECT count(*) AS n FROM items_fts_docsize')
        .get() as { n: number };
      needsRebuild = itemCount.n !== docCount.n;
    }
    db.exec('BEGIN');
    try {
      if (!tableExisted) db.exec(FTS_SCHEMA);
      db.exec(FTS_TRIGGERS);
      if (needsRebuild) {
        db.exec(`INSERT INTO items_fts(items_fts) VALUES ('rebuild')`);
      }
      db.exec('COMMIT');
      this.ftsEnabled = true;
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ROLLBACK pode falhar se a transação já foi desfeita; o estado volta
        // ao do boot anterior e a busca segue no caminho LIKE.
      }
      this.ftsEnabled = false;
    }
  }

  // ---------------------------------------------------------------- fontes

  loadSources(): PlaylistSource[] {
    if (!existsSync(this.sourcesFile)) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.sourcesFile, 'utf8'));
      return Array.isArray(parsed) ? (parsed as PlaylistSource[]) : [];
    } catch {
      return [];
    }
  }

  saveSources(sources: PlaylistSource[]): void {
    atomicWrite(this.sourcesFile, JSON.stringify(sources, null, 2));
  }

  // ------------------------------------------------- catálogo (SQLite/NDJSON)

  /**
   * Reescreve o NDJSON legado mantendo apenas as linhas de outras fontes (ou
   * todas, quando `keepSourceId` é null — ramo defensivo, hoje sem chamador) e
   * anexando `extra` ao fim. Streaming por linhas com buffer fixo: memória
   * O(buffer), não O(catálogo). Em erro, o `.tmp` é removido e o arquivo
   * original permanece intacto.
   */
  private rewriteNdjson(keepSourceId: string | null, extra: readonly MediaItem[] = []): void {
    const tmp = `${this.catalogFile}.${process.pid}.${Date.now()}.tmp`;
    const fd = openSync(tmp, 'w');
    const writer = new LineBatchWriter(fd);
    try {
      if (existsSync(this.catalogFile)) {
        forEachNdjsonLine(this.catalogFile, (line) => {
          const trimmed = line.trim();
          if (trimmed.length === 0) return;
          if (keepSourceId === null) {
            writer.write(trimmed);
            return;
          }
          try {
            if ((JSON.parse(trimmed) as MediaItem).sourceId !== keepSourceId) {
              writer.write(trimmed);
            }
          } catch {
            // linha corrompida: descartada (mesma tolerância do loadItems legado)
          }
        });
      }
      for (const item of extra) writer.write(JSON.stringify(item));
      writer.close();
      closeSync(fd);
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // fd pode já ter sido fechado
      }
      try {
        unlinkSync(tmp);
      } catch {
        // tmp pode não existir
      }
      throw error;
    }
    renameSync(tmp, this.catalogFile);
  }

  /** Anexa linhas ao fim do NDJSON legado, garantindo o separador de linha anterior. */
  private appendNdjsonLines(lines: readonly string[]): void {
    if (lines.length === 0) return;
    let prefix = '';
    const stat = statSync(this.catalogFile, { throwIfNoEntry: false });
    if (stat === undefined) {
      writeFileSync(this.catalogFile, '');
    } else if (stat.size > 0) {
      const fd = openSync(this.catalogFile, 'r');
      try {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, stat.size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      } finally {
        closeSync(fd);
      }
    }
    appendFileSync(this.catalogFile, `${prefix}${lines.join('\n')}\n`, 'utf8');
  }

  /** Todos os itens do catálogo (caminho de teste/compatibilidade; consultas de UI usam queryCatalog). */
  loadItems(): MediaItem[] {
    if (this.db !== null) {
      const items: MediaItem[] = [];
      const stmt = this.db.prepare('SELECT payload_json FROM items');
      for (const row of stmt.iterate()) {
        try {
          items.push(JSON.parse((row as { payload_json: string }).payload_json) as MediaItem);
        } catch {
          // payload corrompido: ignora sem abortar
        }
      }
      return items;
    }
    if (!existsSync(this.catalogFile)) return [];
    const items: MediaItem[] = [];
    for (const line of readFileSync(this.catalogFile, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        items.push(JSON.parse(trimmed) as MediaItem);
      } catch {
        // linha corrompida: ignora sem abortar
      }
    }
    return items;
  }

  /**
   * Lookup por id (ADR-002): no SQLite é SELECT pela PK; no modo legado é
   * varredura streaming (memória O(linha), nunca o catálogo inteiro).
   */
  findItemById(itemId: string): MediaItem | undefined {
    if (this.db !== null) {
      const row = this.db
        .prepare('SELECT payload_json FROM items WHERE id = ?')
        .get(itemId) as { payload_json: string } | undefined;
      if (row === undefined) return undefined;
      try {
        return JSON.parse(row.payload_json) as MediaItem;
      } catch {
        return undefined;
      }
    }
    if (!existsSync(this.catalogFile)) return undefined;
    let found: MediaItem | undefined;
    forEachNdjsonLine(this.catalogFile, (line) => {
      if (found !== undefined) return;
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      try {
        const item = JSON.parse(trimmed) as MediaItem;
        if (item.id === itemId) found = item;
      } catch {
        // linha corrompida: ignorada (mesma tolerância do loadItems legado)
      }
    });
    return found;
  }

  /** Substitui todos os itens de uma fonte (re-sincronização). IDs determinísticos preservam favoritos/histórico. */
  replaceItemsForSource(sourceId: string, items: MediaItem[]): void {
    if (this.db !== null) {
      this.db.exec('BEGIN');
      try {
        this.db.prepare('DELETE FROM items WHERE source_id = ?').run(sourceId);
        this.insertItemsPrepared(items);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      return;
    }
    this.rewriteNdjson(sourceId, items);
  }

  removeItemsForSource(sourceId: string): void {
    if (this.db !== null) {
      this.db.prepare('DELETE FROM items WHERE source_id = ?').run(sourceId);
      return;
    }
    this.rewriteNdjson(sourceId);
  }

  /**
   * Início de substituição em streaming (sync de playlists grandes): apaga os
   * itens da fonte uma vez; os lotes subsequentes entram via
   * {@link insertItemsBatch}. Crash no meio deixa a fonte parcial — o
   * re-sync corrige.
   */
  beginSourceReplace(sourceId: string): void {
    if (this.db !== null) {
      this.db.prepare('DELETE FROM items WHERE source_id = ?').run(sourceId);
      return;
    }
    this.rewriteNdjson(sourceId);
  }

  /** Insere um lote de itens da fonte em uma transação (sync em lotes de ~5.000). */
  insertItemsBatch(sourceId: string, items: MediaItem[]): void {
    if (items.length === 0) return;
    if (this.db !== null) {
      this.db.exec('BEGIN');
      try {
        this.insertItemsPrepared(items);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      return;
    }
    // Modo legado: anexa o lote ao fim do NDJSON (append puro — o custo por
    // lote é O(lote), não O(catálogo); o arquivo inteiro nunca é relido).
    this.appendNdjsonLines(items.map((item) => JSON.stringify(item)));
    void sourceId;
  }

  countItemsForSource(sourceId: string): number {
    if (this.db !== null) {
      const row = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM items WHERE source_id = ?')
        .get(sourceId) as { cnt: number } | undefined;
      return row?.cnt ?? 0;
    }
    if (!existsSync(this.catalogFile)) return 0;
    let count = 0;
    forEachNdjsonLine(this.catalogFile, (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      try {
        if ((JSON.parse(trimmed) as MediaItem).sourceId === sourceId) count += 1;
      } catch {
        // linha corrompida: ignorada (mesma tolerância do loadItems legado)
      }
    });
    return count;
  }

  private insertItemsPrepared(items: MediaItem[]): void {
    const stmt = this.db!.prepare(
      'INSERT OR REPLACE INTO items (id, source_id, title, group_title, category, stream_url, tvg_name, tvg_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
  }

  /** Migração one-time do NDJSON legado para o SQLite (idempotente: só roda em banco novo). */
  private migrateNdjsonToSqlite(): void {
    const items: MediaItem[] = [];
    for (const line of readFileSync(this.catalogFile, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        items.push(JSON.parse(trimmed) as MediaItem);
      } catch {
        // linha corrompida: ignora sem abortar (mesma tolerância do load legado)
      }
    }
    this.db!.exec('BEGIN');
    try {
      this.insertItemsPrepared(items);
      this.db!.exec('COMMIT');
    } catch (error) {
      this.db!.exec('ROLLBACK');
      throw error;
    }
    renameSync(this.catalogFile, `${this.catalogFile}.migrated`);
  }

  // ------------------------------------------------------ consultas SQL

  /**
   * Consulta paginada do catálogo direto no SQLite (WHERE/LIMIT/OFFSET), sem
   * materializar o catálogo inteiro. Favoritos/histórico são mesclados na
   * página retornada (≤ limit itens) a partir dos mapas informados.
   */
  queryCatalog(filter: CatalogQueryFilter): { items: MediaItem[]; total: number } {
    if (this.db === null) {
      // Fallback NDJSON: filtra/conta em streaming (queryCatalogLegacy).
      return this.queryCatalogLegacy(filter);
    }
    const { whereSql, params, useFts, ftsOnly } = this.buildCatalogWhere(filter);
    const favorites = filter.favorites ?? new Set<string>();
    const history = filter.history ?? new Map<string, HistoryRecord>();

    const useHistoryJoin = filter.recentOnly === true;
    let joinSql = '';
    if (useFts) {
      // Busca via FTS5: o índice entrega os rowids; o join volta ao conteúdo.
      joinSql += ' JOIN items_fts f ON f.rowid = i.rowid';
    }
    if (useHistoryJoin) {
      this.ensureHistoryTable(history);
      joinSql += ' INNER JOIN tmp_history h ON h.id = i.id';
    }

    // Busca FTS sem outros filtros: COUNT direto no índice (sem join a items).
    const countSql = ftsOnly
      ? 'SELECT COUNT(*) AS cnt FROM items_fts WHERE items_fts MATCH ?'
      : `SELECT COUNT(*) AS cnt FROM items i${joinSql} WHERE ${whereSql}`;
    const countRow = this.db.prepare(countSql).get(...params) as { cnt: number } | undefined;
    const total = countRow?.cnt ?? 0;

    const orderBy = useHistoryJoin
      ? 'ORDER BY h.last_watched_at DESC, i.title'
      : 'ORDER BY i.title';
    // Busca FTS pode casar centenas de milhares de linhas: o ORDER BY/LIMIT roda
    // sobre (rowid[, chave de ordenação]) — leve — e o payload_json só é buscado
    // para a página vencedora (o join de histórico é refeito no externo para
    // preservar a ordem). Demais caminhos mantêm a consulta única, com plano
    // estável nos índices compostos.
    const outerFrom = useHistoryJoin
      ? 'FROM items i INNER JOIN tmp_history h ON h.id = i.id'
      : 'FROM items i';
    const pageSql = useFts
      ? `SELECT i.payload_json ${outerFrom}
         WHERE i.rowid IN (
           SELECT i.rowid FROM items i${joinSql}
           WHERE ${whereSql}
           ${orderBy}
           LIMIT ? OFFSET ?
         )
         ${orderBy}`
      : `SELECT i.payload_json FROM items i${joinSql} WHERE ${whereSql} ${orderBy} LIMIT ? OFFSET ?`;
    const stmt = this.db.prepare(pageSql);
    const items: MediaItem[] = [];
    for (const row of stmt.iterate(...params, filter.limit, filter.offset)) {
      const item = this.reconstructItem(
        (row as { payload_json: string }).payload_json,
        favorites,
        history,
      );
      if (item !== undefined) items.push(item);
    }
    return { items, total };
  }

  /** Agrupamento por group_title/category via GROUP BY (sem materializar itens). */
  listGroupSummaries(
    category?: string,
    sourceId?: string,
    excludeSourceIds?: readonly string[],
  ): GroupSummary[] {
    if (this.db === null) {
      return this.listGroupsLegacy(category, sourceId, excludeSourceIds);
    }
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (category !== undefined) {
      conditions.push('i.category = ?');
      params.push(category);
    }
    if (sourceId !== undefined) {
      conditions.push('i.source_id = ?');
      params.push(sourceId);
    }
    if (excludeSourceIds !== undefined && excludeSourceIds.length > 0) {
      conditions.push(`i.source_id NOT IN (${excludeSourceIds.map(() => '?').join(', ')})`);
      params.push(...excludeSourceIds);
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const stmt = this.db.prepare(
      `SELECT i.group_title AS group_title, i.category AS category, COUNT(*) AS cnt
       FROM items i
       ${whereSql}
       GROUP BY i.group_title, i.category`,
    );
    const groups = new Map<string, GroupSummary>();
    for (const row of stmt.iterate(...params)) {
      const r = row as { group_title: string; category: MediaCategory; cnt: number };
      const name = r.group_title.length > 0 ? r.group_title : '(Sem grupo)';
      const key = `${name}\u0000${r.category}`;
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.count += r.cnt;
      } else {
        groups.set(key, { name, category: r.category, count: r.cnt });
      }
    }
    return [...groups.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt'),
    );
  }

  private buildCatalogWhere(
    filter: CatalogQueryFilter,
  ): { whereSql: string; params: (string | number)[]; useFts: boolean; ftsOnly: boolean } {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    let useFts = false;
    if (filter.category !== undefined) {
      conditions.push('i.category = ?');
      params.push(filter.category);
    }
    if (filter.sourceId !== undefined) {
      conditions.push('i.source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.groupTitle !== undefined) {
      // Igualdade exata cobre nomes não-ASCII (o lower() do SQLite é ASCII-only
      // e não dobra 'Ç'/'Ã'/'Ê'… do valor gravado); o fallback lower() nos dois
      // lados mantém a comparação case-insensitive para nomes ASCII.
      conditions.push(
        "(i.group_title = ? OR lower(i.group_title) = ? OR (? = '(sem grupo)' AND i.group_title = ''))",
      );
      params.push(
        filter.groupTitle,
        filter.groupTitle.toLowerCase(),
        filter.groupTitle.toLowerCase(),
      );
    }
    const needle =
      filter.search !== undefined ? filter.search.trim().toLowerCase() : '';
    if (needle.length > 0) {
      // FTS5 (unicode61): cada palavra alfanumérica vira uma frase-prefixo
      // ("palavra"*), preservando a semântica de substring do LIKE antigo nos
      // limites de token; palavras combinadas por AND implícito. Pontuação
      // pura não tokeniza: palavras sem [letra|número] são descartadas e, sem
      // nenhuma restante (ou sem FTS5), o LIKE sobre as colunas dedicadas assume.
      const words = needle
        .split(/\s+/)
        .filter((word) => /[\p{L}\p{N}]/u.test(word));
      if (this.ftsEnabled && words.length > 0) {
        conditions.push('items_fts MATCH ?');
        params.push(words.map((word) => `"${word.replace(/"/g, '""')}"*`).join(' '));
        useFts = true;
      } else {
        const like = `%${escapeLike(needle)}%`;
        conditions.push(
          `(lower(i.title) LIKE ? ESCAPE '\\' OR lower(i.group_title) LIKE ? ESCAPE '\\'
            OR lower(i.tvg_name) LIKE ? ESCAPE '\\' OR lower(i.tvg_id) LIKE ? ESCAPE '\\')`,
        );
        params.push(like, like, like, like);
      }
    }
    if (filter.favoritesOnly === true) {
      const favorites = filter.favorites ?? new Set<string>();
      if (favorites.size === 0) {
        conditions.push('0'); // sem favoritos: página vazia
      } else {
        conditions.push(`i.id IN (${[...favorites].map(() => '?').join(', ')})`);
        params.push(...favorites);
      }
    }
    if (filter.excludeSourceIds !== undefined && filter.excludeSourceIds.length > 0) {
      conditions.push(
        `i.source_id NOT IN (${filter.excludeSourceIds.map(() => '?').join(', ')})`,
      );
      params.push(...filter.excludeSourceIds);
    }
    const whereSql = conditions.length > 0 ? conditions.join(' AND ') : '1';
    // Busca FTS como único filtro: o COUNT roda direto no índice FTS (sem join
    // de volta a items) — evita contar por join nas formas de alta cardinalidade
    // (>50k correspondências, ex.: 'esportes'/'c'/'canal').
    const ftsOnly = useFts && conditions.length === 1 && filter.recentOnly !== true;
    return { whereSql, params, useFts, ftsOnly };
  }

  private ensureHistoryTable(history: ReadonlyMap<string, HistoryRecord>): void {
    this.db!.exec('DROP TABLE IF EXISTS tmp_history');
    this.db!.exec('CREATE TEMP TABLE tmp_history (id TEXT PRIMARY KEY, last_watched_at TEXT NOT NULL, last_position_sec INTEGER)');
    if (history.size > 0) {
      const stmt = this.db!.prepare(
        'INSERT INTO tmp_history (id, last_watched_at, last_position_sec) VALUES (?, ?, ?)',
      );
      this.db!.exec('BEGIN');
      try {
        for (const [id, record] of history) {
          stmt.run(id, record.lastWatchedAt, record.lastPositionSec ?? null);
        }
        this.db!.exec('COMMIT');
      } catch (error) {
        this.db!.exec('ROLLBACK');
        throw error;
      }
    }
  }

  private reconstructItem(
    payloadJson: string,
    favorites: ReadonlySet<string>,
    history: ReadonlyMap<string, HistoryRecord>,
  ): MediaItem | undefined {
    try {
      const item = JSON.parse(payloadJson) as MediaItem;
      item.isFavorite = favorites.has(item.id);
      const record = history.get(item.id);
      if (record !== undefined) {
        item.lastWatchedAt = record.lastWatchedAt;
        if (record.lastPositionSec !== undefined) item.lastPositionSec = record.lastPositionSec;
      }
      return item;
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------- fallback NDJSON legado

  /**
   * Consulta paginada do legado em duas passagens de streaming: a primeira
   * filtra e conta guardando só a chave de ordenação de cada correspondência
   * (id, título e timestamp do histórico em recentOnly); a segunda
   * materializa somente a página (janela offset+limit). Memória
   * O(chaves correspondentes + página), nunca o catálogo inteiro.
   */
  private queryCatalogLegacy(filter: CatalogQueryFilter): { items: MediaItem[]; total: number } {
    const favorites = filter.favorites ?? new Set<string>();
    const history = filter.history ?? new Map<string, HistoryRecord>();
    const disabled = new Set(filter.excludeSourceIds ?? []);
    const search =
      filter.search !== undefined && filter.search.trim().length > 0
        ? filter.search.trim().toLowerCase()
        : undefined;
    const group = filter.groupTitle?.toLowerCase();
    const recentOnly = filter.recentOnly === true;

    // Passagem 1: filtra e conta em streaming, guardando apenas a chave de
    // ordenação de cada correspondência (id, título e, em recentOnly, o
    // timestamp do histórico). Itens completos nunca são materializados.
    const matches: { id: string; title: string; watchedAt?: string }[] = [];
    if (existsSync(this.catalogFile)) {
      forEachNdjsonLine(this.catalogFile, (line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        let item: MediaItem;
        try {
          item = JSON.parse(trimmed) as MediaItem;
        } catch {
          return; // linha corrompida: ignorada
        }
        if (disabled.has(item.sourceId)) return;
        if (filter.category !== undefined && item.category !== filter.category) return;
        if (filter.sourceId !== undefined && item.sourceId !== filter.sourceId) return;
        if (group !== undefined) {
          const itemGroup = item.groupTitle.toLowerCase();
          if (itemGroup !== group && !(group === '(sem grupo)' && item.groupTitle.length === 0)) {
            return;
          }
        }
        if (search !== undefined) {
          const hit =
            item.title.toLowerCase().includes(search) ||
            item.groupTitle.toLowerCase().includes(search) ||
            (item.tvgName !== undefined && item.tvgName.toLowerCase().includes(search)) ||
            (item.tvgId !== undefined && item.tvgId.toLowerCase().includes(search));
          if (!hit) return;
        }
        if (filter.favoritesOnly === true && !favorites.has(item.id)) return;
        const record = recentOnly ? history.get(item.id) : undefined;
        if (recentOnly && record === undefined) return;
        matches.push(
          record === undefined
            ? { id: item.id, title: item.title }
            : { id: item.id, title: item.title, watchedAt: record.lastWatchedAt },
        );
      });
    }

    const total = matches.length;
    if (total === 0) return { items: [], total: 0 };

    if (recentOnly) {
      matches.sort((a, b) => {
        const ah = a.watchedAt!;
        const bh = b.watchedAt!;
        return bh > ah ? 1 : bh < ah ? -1 : 0;
      });
    } else {
      matches.sort((a, b) => a.title.localeCompare(b.title, 'pt'));
    }

    // Passagem 2: materializa somente a página (janela offset+limit), na ordem
    // ordenada, relendo o NDJSON em streaming e reparseando só os ids da janela.
    const window = matches.slice(filter.offset, filter.offset + filter.limit);
    const byId = new Map<string, MediaItem>();
    if (window.length > 0 && existsSync(this.catalogFile)) {
      const wanted = new Set(window.map((match) => match.id));
      forEachNdjsonLine(this.catalogFile, (line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        try {
          const item = JSON.parse(trimmed) as MediaItem;
          if (wanted.has(item.id)) byId.set(item.id, item);
        } catch {
          // linha corrompida: ignorada
        }
      });
    }

    const items: MediaItem[] = [];
    for (const match of window) {
      const item = byId.get(match.id);
      if (item === undefined) continue;
      const merged: MediaItem = { ...item, isFavorite: favorites.has(item.id) };
      const record = history.get(item.id);
      if (record !== undefined) {
        merged.lastWatchedAt = record.lastWatchedAt;
        if (record.lastPositionSec !== undefined) merged.lastPositionSec = record.lastPositionSec;
      }
      items.push(merged);
    }
    return { items, total };
  }

  /**
   * Agrupamento em streaming: memória O(nº de grupos), nunca o catálogo
   * inteiro (antes materializava via loadItems()).
   */
  private listGroupsLegacy(
    category?: string,
    sourceId?: string,
    excludeSourceIds?: readonly string[],
  ): GroupSummary[] {
    const disabled = new Set(excludeSourceIds ?? []);
    const groups = new Map<string, GroupSummary>();
    if (!existsSync(this.catalogFile)) return [];
    forEachNdjsonLine(this.catalogFile, (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      let item: MediaItem;
      try {
        item = JSON.parse(trimmed) as MediaItem;
      } catch {
        return; // linha corrompida: ignorada
      }
      if (disabled.has(item.sourceId)) return;
      if (category !== undefined && item.category !== category) return;
      if (sourceId !== undefined && item.sourceId !== sourceId) return;
      const name = item.groupTitle.length > 0 ? item.groupTitle : '(Sem grupo)';
      const key = `${name}\u0000${item.category}`;
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        groups.set(key, { name, category: item.category, count: 1 });
      }
    });
    return [...groups.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt'),
    );
  }

  // ------------------------------------------- favoritos/histórico/settings

  loadFavorites(): Set<string> {
    if (!existsSync(this.favoritesFile)) return new Set();
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.favoritesFile, 'utf8'));
      return new Set(Array.isArray(parsed) ? (parsed as string[]) : []);
    } catch {
      return new Set();
    }
  }

  saveFavorites(favorites: Set<string>): void {
    atomicWrite(this.favoritesFile, JSON.stringify([...favorites]));
  }

  toggleFavorite(itemId: string): boolean {
    const favorites = this.loadFavorites();
    if (favorites.has(itemId)) {
      favorites.delete(itemId);
    } else {
      favorites.add(itemId);
    }
    this.saveFavorites(favorites);
    return favorites.has(itemId);
  }

  /**
   * Define o estado de favorito diretamente (idempotente por estado —
   * nitpick #6 da review do M6): chamadas repetidas com o mesmo valor
   * convergem para ele, sem a ambiguidade do toggle para chamadas
   * concorrentes. Devolve o estado resultante.
   */
  setFavorite(itemId: string, favorite: boolean): boolean {
    const favorites = this.loadFavorites();
    if (favorite) {
      favorites.add(itemId);
    } else {
      favorites.delete(itemId);
    }
    this.saveFavorites(favorites);
    return favorites.has(itemId);
  }

  loadHistory(): Record<string, HistoryRecord> {
    if (!existsSync(this.historyFile)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.historyFile, 'utf8'));
      return parsed !== null && typeof parsed === 'object'
        ? (parsed as Record<string, HistoryRecord>)
        : {};
    } catch {
      return {};
    }
  }

  saveHistory(history: Record<string, HistoryRecord>): void {
    atomicWrite(this.historyFile, JSON.stringify(history, null, 2));
  }

  recordWatch(itemId: string, at: string, positionSec?: number): void {
    const history = this.loadHistory();
    history[itemId] =
      positionSec !== undefined
        ? { lastWatchedAt: at, lastPositionSec: positionSec }
        : { lastWatchedAt: at };
    this.saveHistory(history);
  }

  loadSettings(): PlayerSettings {
    if (!existsSync(this.settingsFile)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.settingsFile, 'utf8'));
      return parsed !== null && typeof parsed === 'object' ? (parsed as PlayerSettings) : {};
    } catch {
      return {};
    }
  }

  /**
   * Mescla com as settings existentes em vez de sobrescrever o objeto
   * inteiro: chaves futuras adicionadas por outros módulos não se perdem.
   */
  saveSettings(settings: PlayerSettings): void {
    const merged: PlayerSettings = { ...this.loadSettings(), ...settings };
    atomicWrite(this.settingsFile, JSON.stringify(merged, null, 2));
  }

  /** Encerra a conexão SQLite (usado em testes e shutdown). */
  close(): void {
    this.db?.close();
  }
}