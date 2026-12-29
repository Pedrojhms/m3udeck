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
  writeFileSync,
  writeSync,
} from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  GroupSummary,
  MediaCategory,
  MediaItem,
  PlaylistSource,
} from '@iptv/contracts';

/**
 * `node:sqlite` nativo (Node 22.5+ / Electron 45). Validado no bootstrap em
 * `main.ts`; quando indisponível, o Store cai no modo NDJSON legado (mesma
 * API, escrita integral do arquivo) — fallback documentado no handoff M3.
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
}

/** Filtro já preparado para a consulta SQL de catálogo (montado pelo CatalogService). */
export interface CatalogQueryFilter {
  category?: MediaCategory;
  sourceId?: string;
  /** Comparação case-insensitive; o rótulo '(Sem grupo)' casa group_title vazio. */
  groupTitle?: string;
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

/** Acumula linhas e as grava em blocos (~1 MB) para evitar syscall por linha. */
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

const ITEMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  group_title TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  stream_url TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id);
CREATE INDEX IF NOT EXISTS idx_items_category ON items(category);
CREATE INDEX IF NOT EXISTS idx_items_group ON items(group_title);
CREATE INDEX IF NOT EXISTS idx_items_title ON items(title);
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
  /** Índice lazy do catálogo por id no modo NDJSON legado. */
  private itemIndex: Map<string, MediaItem> | null = null;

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
      this.db.exec(ITEMS_SCHEMA);
      // Migração one-time e idempotente do NDJSON legado (só em banco novo).
      if (freshDb && existsSync(this.catalogFile)) {
        this.migrateNdjsonToSqlite();
      }
    } else {
      this.db = null;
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
   * todas, quando `keepSourceId` é null) e anexando `extra` ao fim. Streaming
   * por linhas com buffer fixo: memória O(buffer), não O(catálogo).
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
    } finally {
      writer.close();
      closeSync(fd);
    }
    renameSync(tmp, this.catalogFile);
    this.itemIndex = null;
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
   * Lookup indexado por id (ADR-002): no SQLite é SELECT pela PK; no modo
   * legado usa índice lazy do catálogo.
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
    if (this.itemIndex === null) {
      this.itemIndex = new Map(this.loadItems().map((item) => [item.id, item]));
    }
    return this.itemIndex.get(itemId);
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
    this.itemIndex = null;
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
      'INSERT OR REPLACE INTO items (id, source_id, title, group_title, category, stream_url, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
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
      // Fallback NDJSON: materializa e filtra em memória (comportamento legado).
      return this.queryCatalogLegacy(filter);
    }
    const { whereSql, params } = this.buildCatalogWhere(filter);
    const favorites = filter.favorites ?? new Set<string>();
    const history = filter.history ?? new Map<string, HistoryRecord>();

    const useHistoryJoin = filter.recentOnly === true;
    let fromSql = 'FROM items i';
    if (useHistoryJoin) {
      this.ensureHistoryTable(history);
      fromSql =
        'FROM items i INNER JOIN tmp_history h ON h.id = i.id';
    }

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt ${fromSql} WHERE ${whereSql}`)
      .get(...params) as { cnt: number } | undefined;
    const total = countRow?.cnt ?? 0;

    const orderBy = useHistoryJoin
      ? 'ORDER BY h.last_watched_at DESC, i.title'
      : 'ORDER BY i.title';
    const stmt = this.db.prepare(
      `SELECT i.payload_json ${fromSql} WHERE ${whereSql} ${orderBy} LIMIT ? OFFSET ?`,
    );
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
  ): { whereSql: string; params: (string | number)[] } {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.category !== undefined) {
      conditions.push('i.category = ?');
      params.push(filter.category);
    }
    if (filter.sourceId !== undefined) {
      conditions.push('i.source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.groupTitle !== undefined) {
      const group = filter.groupTitle.toLowerCase();
      conditions.push("(lower(i.group_title) = ? OR (? = '(sem grupo)' AND i.group_title = ''))");
      params.push(group, group);
    }
    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const needle = `%${escapeLike(filter.search.trim().toLowerCase())}%`;
      conditions.push(
        `(lower(i.title) LIKE ? ESCAPE '\\' OR lower(i.group_title) LIKE ? ESCAPE '\\'
          OR lower(json_extract(i.payload_json, '$.tvgName')) LIKE ? ESCAPE '\\'
          OR lower(json_extract(i.payload_json, '$.tvgId')) LIKE ? ESCAPE '\\')`,
      );
      params.push(needle, needle, needle, needle);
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
    return { whereSql, params };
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

  private queryCatalogLegacy(filter: CatalogQueryFilter): { items: MediaItem[]; total: number } {
    const favorites = filter.favorites ?? new Set<string>();
    const history = filter.history ?? new Map<string, HistoryRecord>();
    const disabled = new Set(filter.excludeSourceIds ?? []);
    let items = this.loadItems().filter((item) => !disabled.has(item.sourceId));

    if (filter.category !== undefined) items = items.filter((item) => item.category === filter.category);
    if (filter.sourceId !== undefined) items = items.filter((item) => item.sourceId === filter.sourceId);
    if (filter.groupTitle !== undefined) {
      const group = filter.groupTitle.toLowerCase();
      items = items.filter(
        (item) =>
          item.groupTitle.toLowerCase() === group ||
          (group === '(sem grupo)' && item.groupTitle.length === 0),
      );
    }
    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const needle = filter.search.trim().toLowerCase();
      items = items.filter(
        (item) =>
          item.title.toLowerCase().includes(needle) ||
          item.groupTitle.toLowerCase().includes(needle) ||
          (item.tvgName !== undefined && item.tvgName.toLowerCase().includes(needle)) ||
          (item.tvgId !== undefined && item.tvgId.toLowerCase().includes(needle)),
      );
    }
    if (filter.favoritesOnly === true) items = items.filter((item) => favorites.has(item.id));
    if (filter.recentOnly === true) {
      items = items
        .filter((item) => history.has(item.id))
        .sort((a, b) => {
          const ah = history.get(a.id)!.lastWatchedAt;
          const bh = history.get(b.id)!.lastWatchedAt;
          return bh > ah ? 1 : bh < ah ? -1 : 0;
        });
    } else {
      items = items.sort((a, b) => a.title.localeCompare(b.title, 'pt'));
    }

    const total = items.length;
    const page = items.slice(filter.offset, filter.offset + filter.limit).map((item) => {
      const merged: MediaItem = { ...item, isFavorite: favorites.has(item.id) };
      const record = history.get(item.id);
      if (record !== undefined) {
        merged.lastWatchedAt = record.lastWatchedAt;
        if (record.lastPositionSec !== undefined) merged.lastPositionSec = record.lastPositionSec;
      }
      return merged;
    });
    return { items: page, total };
  }

  private listGroupsLegacy(
    category?: string,
    sourceId?: string,
    excludeSourceIds?: readonly string[],
  ): GroupSummary[] {
    const disabled = new Set(excludeSourceIds ?? []);
    let items = this.loadItems().filter((item) => !disabled.has(item.sourceId));
    if (category !== undefined) items = items.filter((item) => item.category === category);
    if (sourceId !== undefined) items = items.filter((item) => item.sourceId === sourceId);
    const groups = new Map<string, GroupSummary>();
    for (const item of items) {
      const name = item.groupTitle.length > 0 ? item.groupTitle : '(Sem grupo)';
      const key = `${name}\u0000${item.category}`;
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        groups.set(key, { name, category: item.category, count: 1 });
      }
    }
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