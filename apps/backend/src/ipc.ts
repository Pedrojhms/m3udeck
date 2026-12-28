import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@iptv/contracts';
import type {
  CatalogQuery,
  CreatePlaylistSourceInput,
  MediaCategory,
  PlayMediaRequest,
  SeekMode,
  UpdatePlaylistSourceInput,
} from '@iptv/contracts';
import { CatalogService } from './catalog.js';
import type { IPlayerEngine } from './player-engine.js';
import { PlaylistService } from './playlists.js';

export interface IpcDependencies {
  playlists: PlaylistService;
  catalog: CatalogService;
  player: IPlayerEngine;
}

/**
 * Registra todos os handlers IPC (Playlists/Catálogo + motor nativo de Player).
 * O preload expõe apenas `IptvBridgeApi`; nenhum `ipcRenderer` cru vaza.
 */
export function registerIpcHandlers(deps: IpcDependencies): void {
  const { playlists, catalog, player } = deps;

  ipcMain.handle(IPC_CHANNELS.PLAYLIST_LIST_SOURCES, () => playlists.listSources());
  ipcMain.handle(IPC_CHANNELS.PLAYLIST_ADD_SOURCE, (_event, input: CreatePlaylistSourceInput) =>
    playlists.addSource(input),
  );
  ipcMain.handle(
    IPC_CHANNELS.PLAYLIST_UPDATE_SOURCE,
    (_event, sourceId: string, patch: UpdatePlaylistSourceInput) =>
      playlists.updateSource(sourceId, patch),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYLIST_REMOVE_SOURCE, (_event, sourceId: string) =>
    playlists.removeSource(sourceId),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYLIST_SYNC_SOURCE, (_event, sourceId: string) =>
    playlists.syncSource(sourceId),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYLIST_PICK_LOCAL_FILE, () => playlists.pickLocalFile());

  ipcMain.handle(IPC_CHANNELS.CATALOG_QUERY, (_event, query: CatalogQuery) =>
    catalog.query(query),
  );
  ipcMain.handle(
    IPC_CHANNELS.CATALOG_GROUPS,
    (_event, category?: MediaCategory, sourceId?: string) =>
      catalog.listGroups(category, sourceId),
  );
  ipcMain.handle(IPC_CHANNELS.CATALOG_TOGGLE_FAVORITE, (_event, itemId: string) =>
    catalog.toggleFavorite(itemId),
  );

  ipcMain.handle(IPC_CHANNELS.PLAYER_DIAGNOSTICS, () => player.getDiagnostics());
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_BINARY_PATH, (_event, binaryPath: string | null) =>
    player.setBinaryPath(binaryPath),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_PICK_BINARY, () => player.pickBinaryPath());
  ipcMain.handle(IPC_CHANNELS.PLAYER_PLAY, (_event, request: PlayMediaRequest) =>
    player.play(request),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_PAUSE, () => player.pause());
  ipcMain.handle(IPC_CHANNELS.PLAYER_RESUME, () => player.resume());
  ipcMain.handle(IPC_CHANNELS.PLAYER_STOP, () => player.stop());
  ipcMain.handle(IPC_CHANNELS.PLAYER_SEEK, (_event, positionSec: number, mode?: SeekMode) =>
    player.seek(positionSec, mode),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_VOLUME, (_event, volume: number) =>
    player.setVolume(volume),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_MUTED, (_event, muted: boolean) =>
    player.setMuted(muted),
  );
  ipcMain.handle(
    IPC_CHANNELS.PLAYER_SELECT_TRACK,
    (_event, type: 'audio' | 'sub', trackId: number | null) =>
      player.selectTrack(type, trackId),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_VIEWPORT, (_event, bounds) =>
    player.setViewport(bounds),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_GET_STATE, () => player.getState());
}