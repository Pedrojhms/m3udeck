import type {
  CatalogPage,
  CatalogQuery,
  CreatePlaylistSourceInput,
  EngineDiagnostics,
  GroupSummary,
  IptvBridgeApi,
  MediaCategory,
  MediaItem,
  PlayMediaRequest,
  PlayerState,
  PlayerViewportBounds,
  PlaylistSource,
  SyncPlaylistResult,
  UpdatePlaylistSourceInput,
} from '@iptv/contracts';
import {
  DEMO_LOCAL_SOURCE_ID,
  DEMO_SOURCE_ID,
  generateDemoItems,
  makeDemoSources,
  type MockOptions,
} from './mockData.js';

export type { MockOptions };

const DEFAULT_ITEM_COUNT = 320;
const PAGE_LIMIT_CLAMP = 500;

function clampLimit(limit: number | undefined): number {
  if (limit == null || !Number.isFinite(limit) || limit <= 0) return 100;
  return Math.min(Math.floor(limit), PAGE_LIMIT_CLAMP);
}

function matchesSearch(item: MediaItem, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return (
    item.title.toLowerCase().includes(needle) ||
    item.groupTitle.toLowerCase().includes(needle) ||
    (item.seriesMeta?.seriesName.toLowerCase().includes(needle) ?? false)
  );
}

/**
 * Mock tipado completo de `IptvBridgeApi`, usado quando o renderer roda isolado
 * (navegador/Vite) sem o preload do Electron. Gera dados realistas de Canais,
 * Filmes e Séries e suporta catálogos de 10.000+ itens via `itemCount`.
 */
export function createMockBridge(options: MockOptions = {}): IptvBridgeApi {
  const itemCount = options.itemCount ?? DEFAULT_ITEM_COUNT;
  const onlyCategory = options.onlyCategory;
  let engineAvailable = options.engineAvailable ?? true;
  let binaryPath = options.binaryPath ?? (engineAvailable ? 'C:\\Tools\\mpv\\mpv.exe' : null);
  const pickFilePath = options.pickFilePath ?? 'C:\\Users\\demo\\Downloads\\nova-playlist.m3u8';
  const pickBinary = options.pickBinaryPathValue ?? 'C:\\Tools\\mpv\\mpv.exe';
  const durationSec = options.durationSec === undefined ? 3600 : options.durationSec;
  const playLoadingMs = options.playLoadingMs ?? 0;
  let failPlayWith = options.failPlayWith;
  const viewportListener = options.viewportListener;

  const sources: PlaylistSource[] = makeDemoSources();
  const items: MediaItem[] = generateDemoItems(DEMO_SOURCE_ID, itemCount, onlyCategory);
  sources[0]!.itemCount = items.length;

  let nextSourceNumber = 1;
  const listeners = new Set<(state: PlayerState) => void>();

  const playerState: PlayerState = {
    status: engineAvailable ? 'idle' : 'missing_binary',
    currentItemId: null,
    currentTitle: null,
    positionSec: 0,
    durationSec: null,
    volume: 80,
    muted: false,
    tracks: [],
    errorMessage: null,
    engineBinaryPath: binaryPath,
  };

  function emitState(): void {
    const snapshot: PlayerState = { ...playerState, tracks: [...playerState.tracks] };
    for (const listener of listeners) listener(snapshot);
  }

  function diagnostics(): EngineDiagnostics {
    return {
      available: engineAvailable && binaryPath != null,
      binaryPath,
      version: engineAvailable && binaryPath != null ? 'mpv 0.39.0' : null,
      errorMessage:
        engineAvailable && binaryPath != null
          ? null
          : 'Binário mpv.exe não encontrado. Escolha o caminho do executável.',
    };
  }

  function findSource(id: string): PlaylistSource {
    const source = sources.find((candidate) => candidate.id === id);
    if (!source) throw new Error(`Fonte não encontrada: ${id}`);
    return source;
  }

  function enabledSourceIdSet(): Set<string> {
    return new Set(sources.filter((source) => source.enabled).map((source) => source.id));
  }

  function regenerateForSource(sourceId: string, count: number, hint: string): MediaItem[] {
    const category: MediaCategory | undefined =
      hint === 'live' || hint === 'movie' || hint === 'series' ? hint : undefined;
    return generateDemoItems(sourceId, count, category);
  }

  return {
    playlists: {
      async listSources(): Promise<PlaylistSource[]> {
        return sources.map((source) => ({ ...source }));
      },

      async addSource(input: CreatePlaylistSourceInput): Promise<PlaylistSource> {
        const source: PlaylistSource = {
          id: `src-user-${nextSourceNumber}`,
          name: input.name,
          kind: input.kind,
          location: input.location,
          categoryHint: input.categoryHint ?? 'auto',
          enabled: true,
          autoRefresh: input.autoRefresh ?? false,
          lastSyncedAt: null,
          itemCount: 0,
          lastError: null,
        };
        nextSourceNumber += 1;
        sources.push(source);
        return { ...source };
      },

      async updateSource(sourceId: string, patch: UpdatePlaylistSourceInput): Promise<PlaylistSource> {
        const source = findSource(sourceId);
        if (patch.name != null) source.name = patch.name;
        if (patch.categoryHint != null) source.categoryHint = patch.categoryHint;
        if (patch.enabled != null) source.enabled = patch.enabled;
        if (patch.autoRefresh != null) source.autoRefresh = patch.autoRefresh;
        return { ...source };
      },

      async removeSource(sourceId: string): Promise<void> {
        const index = sources.findIndex((candidate) => candidate.id === sourceId);
        if (index >= 0) sources.splice(index, 1);
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]!.sourceId === sourceId) items.splice(i, 1);
        }
      },

      async syncSource(sourceId: string): Promise<SyncPlaylistResult> {
        const source = findSource(sourceId);
        const started = Date.now();
        const count = source.id === DEMO_SOURCE_ID ? itemCount : 24;
        const regenerated = regenerateForSource(source.id, count, source.categoryHint);
        // Preserva favoritos entre re-syncs pelo ID determinístico.
        const favorites = new Set(items.filter((item) => item.isFavorite).map((item) => item.id));
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]!.sourceId === source.id) items.splice(i, 1);
        }
        for (const item of regenerated) {
          if (favorites.has(item.id)) item.isFavorite = true;
          items.push(item);
        }
        source.lastSyncedAt = new Date().toISOString();
        source.itemCount = regenerated.length;
        source.lastError = null;
        return {
          source: { ...source },
          parsedCount: regenerated.length,
          warningsCount: regenerated.length % 3,
          durationMs: Date.now() - started + 42,
        };
      },

      async pickLocalFile(): Promise<string | null> {
        return pickFilePath;
      },
    },

    catalog: {
      async query(query: CatalogQuery): Promise<CatalogPage> {
        const limit = clampLimit(query.limit);
        const offset = Math.max(0, query.offset ?? 0);
        const enabledSourceIds = enabledSourceIdSet();
        let filtered = items.filter((item) => enabledSourceIds.has(item.sourceId));
        if (query.category) filtered = filtered.filter((item) => item.category === query.category);
        if (query.sourceId) filtered = filtered.filter((item) => item.sourceId === query.sourceId);
        if (query.groupTitle) {
          filtered = filtered.filter((item) => item.groupTitle === query.groupTitle);
        }
        if (query.search) filtered = filtered.filter((item) => matchesSearch(item, query.search!));
        if (query.favoritesOnly) filtered = filtered.filter((item) => item.isFavorite);
        if (query.recentOnly) {
          filtered = filtered
            .filter((item) => item.lastWatchedAt != null)
            .sort((a, b) => (b.lastWatchedAt ?? '').localeCompare(a.lastWatchedAt ?? ''));
        } else {
          filtered = [...filtered].sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
        }
        const page = filtered.slice(offset, offset + limit);
        return { items: page.map((item) => ({ ...item })), total: filtered.length, offset, limit };
      },

      async listGroups(category?: MediaCategory, sourceId?: string): Promise<GroupSummary[]> {
        const enabledSourceIds = enabledSourceIdSet();
        const counts = new Map<string, { category: MediaCategory; count: number }>();
        for (const item of items) {
          if (!enabledSourceIds.has(item.sourceId)) continue;
          if (category && item.category !== category) continue;
          if (sourceId && item.sourceId !== sourceId) continue;
          const key = `${item.category}\u0000${item.groupTitle}`;
          const existing = counts.get(key);
          if (existing) existing.count += 1;
          else counts.set(key, { category: item.category, count: 1 });
        }
        return [...counts.entries()]
          .map(([key, value]) => {
            const name = key.split('\u0000')[1] ?? '';
            return { name, category: value.category, count: value.count };
          })
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
      },

      async toggleFavorite(itemId: string): Promise<{ itemId: string; isFavorite: boolean }> {
        const item = items.find((candidate) => candidate.id === itemId);
        if (!item) throw new Error(`Item não encontrado: ${itemId}`);
        item.isFavorite = !item.isFavorite;
        return { itemId, isFavorite: item.isFavorite };
      },
    },

    player: {
      async getDiagnostics(): Promise<EngineDiagnostics> {
        return diagnostics();
      },

      async setBinaryPath(path: string | null): Promise<EngineDiagnostics> {
        binaryPath = path;
        // Definir (ou limpar) o caminho atualiza a disponibilidade efetiva do motor.
        engineAvailable = path != null;
        playerState.engineBinaryPath = path;
        if (path != null && playerState.status === 'missing_binary') playerState.status = 'idle';
        emitState();
        return diagnostics();
      },

      async pickBinaryPath(): Promise<string | null> {
        return pickBinary;
      },

      async play(request: PlayMediaRequest): Promise<void> {
        if (failPlayWith != null) {
          const message = failPlayWith;
          failPlayWith = undefined; // falha única: a nova tentativa (retry) funciona.
          playerState.errorMessage = message;
          playerState.status = 'error';
          emitState();
          return;
        }
        playerState.currentItemId = request.itemId;
        playerState.currentTitle = request.title;
        playerState.positionSec = request.startPositionSec ?? 0;
        playerState.durationSec = durationSec;
        playerState.errorMessage = null;
        playerState.status = engineAvailable && binaryPath != null ? 'loading' : 'missing_binary';
        playerState.tracks = [
          { id: 1, type: 'audio', title: 'Áudio original', lang: 'por', selected: true },
          { id: 2, type: 'sub', title: 'Legendas', lang: 'por', selected: false },
        ];
        emitState();
        if (playerState.status === 'loading') {
          const itemId = request.itemId;
          setTimeout(() => {
            // Só avança se o mesmo item ainda estiver carregando (stop/replay no meio cancela).
            if (playerState.currentItemId === itemId && playerState.status === 'loading') {
              playerState.status = 'playing';
              emitState();
            }
          }, playLoadingMs);
        }
      },

      async pause(): Promise<void> {
        if (playerState.status === 'playing') {
          playerState.status = 'paused';
          emitState();
        }
      },

      async resume(): Promise<void> {
        if (playerState.status === 'paused') {
          playerState.status = 'playing';
          emitState();
        }
      },

      async stop(): Promise<void> {
        playerState.status = 'idle';
        playerState.currentItemId = null;
        playerState.currentTitle = null;
        playerState.positionSec = 0;
        playerState.durationSec = null;
        playerState.tracks = [];
        emitState();
      },

      async seek(positionSec: number): Promise<void> {
        playerState.positionSec = Math.max(0, positionSec);
        emitState();
      },

      async setVolume(volume: number): Promise<void> {
        playerState.volume = Math.min(100, Math.max(0, Math.round(volume)));
        emitState();
      },

      async setMuted(muted: boolean): Promise<void> {
        playerState.muted = muted;
        emitState();
      },

      async selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void> {
        for (const track of playerState.tracks) {
          if (track.type === type) track.selected = track.id === trackId;
        }
        emitState();
      },

      async setViewport(bounds: PlayerViewportBounds): Promise<void> {
        // Registra a última bounds medida pelo renderer para asserções de teste.
        viewportListener?.(bounds);
      },

      async getState(): Promise<PlayerState> {
        return { ...playerState, tracks: [...playerState.tracks] };
      },

      onStateChanged(listener: (state: PlayerState) => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
}

export { DEMO_SOURCE_ID, DEMO_LOCAL_SOURCE_ID };