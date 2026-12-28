import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import type { MediaItem, PlaylistSource } from '@iptv/contracts';

export interface HistoryRecord {
  lastWatchedAt: string;
  lastPositionSec?: number;
}

export interface PlayerSettings {
  mpvBinaryPath?: string | null;
}

function atomicWrite(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, 'utf8');
  renameSync(tmp, file);
}

/**
 * Persistência estruturada em diretório configurável (ADR-002):
 * fontes, catálogo (NDJSON), favoritos e histórico.
 * Em runtime usa `app.getPath('userData')`; em testes, `os.tmpdir()` isolado.
 */
export class Store {
  readonly dir: string;
  private readonly sourcesFile: string;
  private readonly catalogFile: string;
  private readonly favoritesFile: string;
  private readonly historyFile: string;
  private readonly settingsFile: string;
  /** Índice lazy do catálogo por id (ADR-002: lookup indexado, sem re-parsear). */
  private itemIndex: Map<string, MediaItem> | null = null;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.sourcesFile = path.join(dir, 'sources.json');
    this.catalogFile = path.join(dir, 'catalog.ndjson');
    this.favoritesFile = path.join(dir, 'favorites.json');
    this.historyFile = path.join(dir, 'history.json');
    this.settingsFile = path.join(dir, 'settings.json');
  }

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

  loadItems(): MediaItem[] {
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
   * Lookup indexado por id (ADR-002): constrói um índice lazy do catálogo e
   * o invalida em toda escrita, evitando re-parsear o NDJSON a cada consulta.
   */
  findItemById(itemId: string): MediaItem | undefined {
    if (this.itemIndex === null) {
      this.itemIndex = new Map(this.loadItems().map((item) => [item.id, item]));
    }
    return this.itemIndex.get(itemId);
  }

  /** Substitui todos os itens de uma fonte (re-sincronização). IDs determinísticos preservam favoritos/histórico. */
  replaceItemsForSource(sourceId: string, items: MediaItem[]): void {
    const others = this.loadItems().filter((item) => item.sourceId !== sourceId);
    const all = [...others, ...items];
    const data = all.map((item) => JSON.stringify(item)).join('\n');
    atomicWrite(this.catalogFile, data.length > 0 ? `${data}\n` : '');
    this.itemIndex = null;
  }

  removeItemsForSource(sourceId: string): void {
    const others = this.loadItems().filter((item) => item.sourceId !== sourceId);
    const data = others.map((item) => JSON.stringify(item)).join('\n');
    atomicWrite(this.catalogFile, data.length > 0 ? `${data}\n` : '');
    this.itemIndex = null;
  }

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
}