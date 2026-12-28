import { readFileSync } from 'node:fs';
import type { MediaItem, PlaylistSource, SyncPlaylistResult } from '@iptv/contracts';
import { classifyEntry } from './parser/classify.js';
import { parseExtendedM3u } from './parser/m3u.js';
import { makeItemId } from './ids.js';
import { Store } from './store.js';

const REMOTE_TIMEOUT_MS = 30_000;

function validateRemoteLocation(location: string): void {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw new Error(`URL remota inválida: ${location}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Esquema não suportado para playlist remota: ${url.protocol}`);
  }
}

/**
 * Sincronização de fontes: download remoto HTTP/HTTPS (sem CORS, via Node)
 * ou leitura de arquivo local `.m3u`/`.m3u8`, com parse tolerante,
 * classificação e persistência do catálogo.
 */
export class SyncService {
  constructor(private readonly store: Store) {}

  async syncSource(source: PlaylistSource): Promise<SyncPlaylistResult> {
    const startedAt = Date.now();
    try {
      const text =
        source.kind === 'url'
          ? await this.fetchRemote(source.location)
          : this.readLocal(source.location);

      const parsed = parseExtendedM3u(text, {
        allowLocalPaths: source.kind === 'file',
      });

      const favorites = this.store.loadFavorites();
      const history = this.store.loadHistory();

      const items: MediaItem[] = parsed.entries.map((entry) => {
        const id = makeItemId(source.id, entry.streamUrl, entry.title);
        const classification = classifyEntry(entry, source.categoryHint);
        const historyRecord = history[id];
        const item: MediaItem = {
          id,
          sourceId: source.id,
          title: entry.title,
          streamUrl: entry.streamUrl,
          category: classification.category,
          groupTitle: entry.groupTitle,
          isFavorite: favorites.has(id),
        };
        if (entry.tvgId !== undefined) item.tvgId = entry.tvgId;
        if (entry.tvgName !== undefined) item.tvgName = entry.tvgName;
        if (entry.tvgLogo !== undefined) item.tvgLogo = entry.tvgLogo;
        if (entry.headers !== undefined) item.headers = entry.headers;
        if (classification.seriesMeta !== undefined) item.seriesMeta = classification.seriesMeta;
        if (historyRecord !== undefined) {
          item.lastWatchedAt = historyRecord.lastWatchedAt;
          if (historyRecord.lastPositionSec !== undefined) {
            item.lastPositionSec = historyRecord.lastPositionSec;
          }
        }
        return item;
      });

      this.store.replaceItemsForSource(source.id, items);

      source.lastSyncedAt = new Date().toISOString();
      source.itemCount = items.length;
      source.lastError = null;
      const sources = this.store.loadSources();
      const index = sources.findIndex((s) => s.id === source.id);
      if (index >= 0) sources[index] = source;
      this.store.saveSources(sources);

      return {
        source,
        parsedCount: items.length,
        warningsCount: parsed.warningsCount,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      source.lastError = message;
      const sources = this.store.loadSources();
      const index = sources.findIndex((s) => s.id === source.id);
      if (index >= 0) sources[index] = source;
      this.store.saveSources(sources);
      throw error;
    }
  }

  private async fetchRemote(location: string): Promise<string> {
    validateRemoteLocation(location);
    const response = await fetch(location, {
      redirect: 'follow',
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      headers: { 'user-agent': 'iptv-windows-player/0.1' },
    });
    if (!response.ok) {
      throw new Error(`Falha no download (${response.status} ${response.statusText}): ${location}`);
    }
    return response.text();
  }

  private readLocal(location: string): string {
    if (location.startsWith('-')) {
      throw new Error(`Caminho local inválido: ${location}`);
    }
    try {
      return readFileSync(location, 'utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Falha ao ler arquivo local ${location}: ${message}`, { cause: error });
    }
  }
}