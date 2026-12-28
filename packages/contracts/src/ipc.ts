import type {
  CatalogPage,
  CatalogQuery,
  CreatePlaylistSourceInput,
  GroupSummary,
  MediaCategory,
  PlaylistSource,
  SyncPlaylistResult,
  UpdatePlaylistSourceInput,
} from './playlist.js';
import type {
  EngineDiagnostics,
  PlayerState,
  PlayerViewportBounds,
  PlayMediaRequest,
} from './player.js';

export const IPTV_API_GLOBAL_KEY = 'iptvApi' as const;

export const IPC_CHANNELS = {
  // Playlists & Catalog
  PLAYLIST_LIST_SOURCES: 'iptv:playlist:list-sources',
  PLAYLIST_ADD_SOURCE: 'iptv:playlist:add-source',
  PLAYLIST_UPDATE_SOURCE: 'iptv:playlist:update-source',
  PLAYLIST_REMOVE_SOURCE: 'iptv:playlist:remove-source',
  PLAYLIST_SYNC_SOURCE: 'iptv:playlist:sync-source',
  PLAYLIST_PICK_LOCAL_FILE: 'iptv:playlist:pick-local-file',
  CATALOG_QUERY: 'iptv:catalog:query',
  CATALOG_GROUPS: 'iptv:catalog:groups',
  CATALOG_TOGGLE_FAVORITE: 'iptv:catalog:toggle-favorite',

  // Native Player (mpv)
  PLAYER_DIAGNOSTICS: 'iptv:player:diagnostics',
  PLAYER_SET_BINARY_PATH: 'iptv:player:set-binary-path',
  PLAYER_PICK_BINARY: 'iptv:player:pick-binary',
  PLAYER_PLAY: 'iptv:player:play',
  PLAYER_PAUSE: 'iptv:player:pause',
  PLAYER_RESUME: 'iptv:player:resume',
  PLAYER_STOP: 'iptv:player:stop',
  PLAYER_SEEK: 'iptv:player:seek',
  PLAYER_SET_VOLUME: 'iptv:player:set-volume',
  PLAYER_SET_MUTED: 'iptv:player:set-muted',
  PLAYER_SELECT_TRACK: 'iptv:player:select-track',
  PLAYER_SET_VIEWPORT: 'iptv:player:set-viewport',
  PLAYER_GET_STATE: 'iptv:player:get-state',

  // Events (Main -> Renderer)
  PLAYER_STATE_CHANGED: 'iptv:player:state-changed',
} as const;

export interface IptvBridgeApi {
  playlists: {
    listSources(): Promise<PlaylistSource[]>;
    addSource(input: CreatePlaylistSourceInput): Promise<PlaylistSource>;
    updateSource(sourceId: string, patch: UpdatePlaylistSourceInput): Promise<PlaylistSource>;
    removeSource(sourceId: string): Promise<void>;
    syncSource(sourceId: string): Promise<SyncPlaylistResult>;
    pickLocalFile(): Promise<string | null>;
  };
  catalog: {
    query(query: CatalogQuery): Promise<CatalogPage>;
    listGroups(category?: MediaCategory, sourceId?: string): Promise<GroupSummary[]>;
    toggleFavorite(itemId: string): Promise<{ itemId: string; isFavorite: boolean }>;
  };
  player: {
    getDiagnostics(): Promise<EngineDiagnostics>;
    setBinaryPath(binaryPath: string | null): Promise<EngineDiagnostics>;
    pickBinaryPath(): Promise<string | null>;
    play(request: PlayMediaRequest): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    stop(): Promise<void>;
    seek(positionSec: number): Promise<void>;
    setVolume(volume: number): Promise<void>;
    setMuted(muted: boolean): Promise<void>;
    selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void>;
    setViewport(bounds: PlayerViewportBounds): Promise<void>;
    getState(): Promise<PlayerState>;
    onStateChanged(listener: (state: PlayerState) => void): () => void;
  };
}
