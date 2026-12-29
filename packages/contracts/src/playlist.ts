export type MediaCategory = 'live' | 'movie' | 'series';

export type PlaylistSourceKind = 'url' | 'file';

export type PlaylistCategoryHint = 'auto' | MediaCategory;

export interface PlaylistSource {
  id: string;
  name: string;
  kind: PlaylistSourceKind;
  /** HTTP/HTTPS URL or absolute local file path */
  location: string;
  categoryHint: PlaylistCategoryHint;
  enabled: boolean;
  autoRefresh: boolean;
  lastSyncedAt: string | null;
  itemCount: number;
  lastError: string | null;
}

export interface CreatePlaylistSourceInput {
  name: string;
  kind: PlaylistSourceKind;
  location: string;
  categoryHint?: PlaylistCategoryHint;
  autoRefresh?: boolean;
}

export interface UpdatePlaylistSourceInput {
  name?: string;
  categoryHint?: PlaylistCategoryHint;
  enabled?: boolean;
  autoRefresh?: boolean;
}

export interface StreamHttpHeaders {
  userAgent?: string;
  referrer?: string;
}

export interface SeriesEpisodeMeta {
  seriesName: string;
  season?: number;
  episode?: number;
}

export interface MediaItem {
  /** Deterministic ID derived from sourceId + streamUrl + title */
  id: string;
  sourceId: string;
  title: string;
  streamUrl: string;
  category: MediaCategory;
  groupTitle: string;
  tvgId?: string;
  tvgName?: string;
  tvgLogo?: string;
  headers?: StreamHttpHeaders;
  seriesMeta?: SeriesEpisodeMeta;
  isFavorite: boolean;
  lastWatchedAt?: string;
  lastPositionSec?: number;
}

export interface GroupSummary {
  name: string;
  category: MediaCategory;
  count: number;
}

export interface CatalogQuery {
  category?: MediaCategory;
  sourceId?: string;
  groupTitle?: string;
  search?: string;
  favoritesOnly?: boolean;
  recentOnly?: boolean;
  offset?: number;
  limit?: number;
}

export interface CatalogPage {
  items: MediaItem[];
  total: number;
  offset: number;
  limit: number;
}

export interface SyncPlaylistResult {
  source: PlaylistSource;
  parsedCount: number;
  warningsCount: number;
  durationMs: number;
}

export type PlaylistSyncPhase = 'download' | 'parse' | 'persist';

export interface PlaylistSyncProgress {
  sourceId: string;
  phase: PlaylistSyncPhase;
  /** Bytes recebidos até o momento (fase `download`). */
  receivedBytes?: number;
  /** Total anunciado pelo servidor, quando conhecido (fase `download`). */
  totalBytes?: number;
  /** Itens parseados até o momento (fase `parse`). */
  parsedCount?: number;
}
