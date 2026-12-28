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

      // Deduplicação estável por ID determinístico (ADR-002 §2): entradas repetidas
      // no mesmo M3U não geram itens duplicados nem contaminam parsedCount/itemCount.
      const seenIds = new Set<string>();
      let duplicatesCount = 0;
      const items: MediaItem[] = [];
      for (const entry of parsed.entries) {
        const id = makeItemId(source.id, entry.streamUrl, entry.title);
        if (seenIds.has(id)) {
          duplicatesCount += 1;
          continue;
        }
        seenIds.add(id);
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
        items.push(item);
      }

      this.store.replaceItemsForSource(source.id, items);

      const syncedAt = new Date().toISOString();
      this.patchSourceFields(source.id, {
        lastSyncedAt: syncedAt,
        itemCount: items.length,
        lastError: null,
      });
      source.lastSyncedAt = syncedAt;
      source.itemCount = items.length;
      source.lastError = null;

      return {
        source,
        parsedCount: items.length,
        warningsCount: parsed.warningsCount + duplicatesCount,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.patchSourceFields(source.id, { lastError: message });
      source.lastError = message;
      throw error;
    }
  }

  /**
   * Aplica apenas os campos de sync sobre o registro persistido (recarregado do
   * store), preservando edições concorrentes de `updateSource` (nome, categoria,
   * enabled, autoRefresh) feitas durante um download remoto longo.
   */
  private patchSourceFields(
    sourceId: string,
    fields: Partial<PlaylistSource>,
  ): void {
    const sources = this.store.loadSources();
    const index = sources.findIndex((s) => s.id === sourceId);
    if (index < 0) return;
    const persisted = sources[index]!;
    if (fields.lastSyncedAt !== undefined) persisted.lastSyncedAt = fields.lastSyncedAt;
    if (fields.itemCount !== undefined) persisted.itemCount = fields.itemCount;
    if (fields.lastError !== undefined) persisted.lastError = fields.lastError;
    sources[index] = persisted;
    this.store.saveSources(sources);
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