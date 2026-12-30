// Preload (sandboxed): compilado para CommonJS (.cjs) pelo tsconfig NodeNext.
// Constants espelham `@m3udeck/contracts` (src/ipc.ts); a equivalência é verificada
// pelo teste `ipc-constants.test.ts` para evitar divergência Main↔Preload.
import type { GatewayStatus, IptvBridgeApi, OverlayCommand, PlayerState, PlayerViewState, PlaylistSyncProgress, UpdateStateChangedEvent } from '@m3udeck/contracts';
import { contextBridge, ipcRenderer } from 'electron';

const IPTV_API_GLOBAL_KEY = 'iptvApi';

const IPC_CHANNELS = {
  PLAYLIST_LIST_SOURCES: 'iptv:playlist:list-sources',
  PLAYLIST_ADD_SOURCE: 'iptv:playlist:add-source',
  PLAYLIST_UPDATE_SOURCE: 'iptv:playlist:update-source',
  PLAYLIST_REMOVE_SOURCE: 'iptv:playlist:remove-source',
  PLAYLIST_SYNC_SOURCE: 'iptv:playlist:sync-source',
  PLAYLIST_PICK_LOCAL_FILE: 'iptv:playlist:pick-local-file',
  CATALOG_QUERY: 'iptv:catalog:query',
  CATALOG_GROUPS: 'iptv:catalog:groups',
  CATALOG_TOGGLE_FAVORITE: 'iptv:catalog:toggle-favorite',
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
  UPDATE_CHECK: 'iptv:update:check',
  UPDATE_GET_STATE: 'iptv:update:get-state',
  UPDATE_INSTALL: 'iptv:update:install',
  UPDATE_OPEN_RELEASE: 'iptv:update:open-release',
  PLAYER_STATE_CHANGED: 'iptv:player:state-changed',
  PLAYLIST_SYNC_PROGRESS: 'iptv:playlist:sync-progress',
  UPDATE_STATE_CHANGED: 'iptv:update:state-changed',
  GATEWAY_GET_STATUS: 'iptv:gateway:get-status',
  GATEWAY_SET_ENABLED: 'iptv:gateway:set-enabled',
  GATEWAY_SET_PORT: 'iptv:gateway:set-port',
  GATEWAY_ROTATE_TOKEN: 'iptv:gateway:rotate-token',
  GATEWAY_STATE_CHANGED: 'iptv:gateway:state-changed',
  PLAYER_OVERLAY_COMMAND: 'iptv:player:overlay-command',
  PLAYER_VIEW_STATE: 'iptv:player:view-state',
  PLAYER_GET_VIEW_STATE: 'iptv:player:get-view-state',
} as const;

const api: IptvBridgeApi = {
  playlists: {
    listSources: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_LIST_SOURCES),
    addSource: (input) => ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_ADD_SOURCE, input),
    updateSource: (sourceId, patch) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_UPDATE_SOURCE, sourceId, patch),
    removeSource: (sourceId) => ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_REMOVE_SOURCE, sourceId),
    syncSource: (sourceId) => ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_SYNC_SOURCE, sourceId),
    pickLocalFile: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYLIST_PICK_LOCAL_FILE),
    onSyncProgress: (listener) => {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        progress: PlaylistSyncProgress,
      ): void => {
        listener(progress);
      };
      ipcRenderer.on(IPC_CHANNELS.PLAYLIST_SYNC_PROGRESS, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PLAYLIST_SYNC_PROGRESS, wrapped);
      };
    },
  },
  catalog: {
    query: (query) => ipcRenderer.invoke(IPC_CHANNELS.CATALOG_QUERY, query),
    listGroups: (category, sourceId) =>
      ipcRenderer.invoke(IPC_CHANNELS.CATALOG_GROUPS, category, sourceId),
    toggleFavorite: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.CATALOG_TOGGLE_FAVORITE, itemId),
  },
  player: {
    getDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_DIAGNOSTICS),
    setBinaryPath: (binaryPath) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SET_BINARY_PATH, binaryPath),
    pickBinaryPath: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_PICK_BINARY),
    play: (request) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_PLAY, request),
    pause: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_PAUSE),
    resume: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_RESUME),
    stop: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_STOP),
    // NB-1: o `mode` precisa chegar ao Main — o contrato (ipc.ts:95) declara
    // seek(positionSec, mode?); descartá-lo aqui anulava o seek relativo.
    seek: (positionSec, mode) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SEEK, positionSec, mode),
    setVolume: (volume) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SET_VOLUME, volume),
    setMuted: (muted) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SET_MUTED, muted),
    selectTrack: (type, trackId) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SELECT_TRACK, type, trackId),
    setViewport: (bounds) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_SET_VIEWPORT, bounds),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_GET_STATE),
    onStateChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: PlayerState): void => {
        listener(state);
      };
      ipcRenderer.on(IPC_CHANNELS.PLAYER_STATE_CHANGED, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PLAYER_STATE_CHANGED, wrapped);
      };
    },
    sendOverlayCommand: (command) =>
      ipcRenderer.invoke(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND, command),
    setViewState: (state) => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_VIEW_STATE, state),
    getViewState: () => ipcRenderer.invoke(IPC_CHANNELS.PLAYER_GET_VIEW_STATE),
    onViewStateChange: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: PlayerViewState): void => {
        listener(state);
      };
      ipcRenderer.on(IPC_CHANNELS.PLAYER_VIEW_STATE, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PLAYER_VIEW_STATE, wrapped);
      };
    },
    onOverlayCommand: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, command: OverlayCommand): void => {
        listener(command);
      };
      ipcRenderer.on(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND, wrapped);
      };
    },
  },
  update: {
    check: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
    getState: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_GET_STATE),
    install: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),
    openReleasePage: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_OPEN_RELEASE),
    onStateChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: UpdateStateChangedEvent): void => {
        listener(state);
      };
      ipcRenderer.on(IPC_CHANNELS.UPDATE_STATE_CHANGED, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATE_CHANGED, wrapped);
      };
    },
  },
  gateway: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.GATEWAY_GET_STATUS),
    setEnabled: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.GATEWAY_SET_ENABLED, enabled),
    setPort: (port) => ipcRenderer.invoke(IPC_CHANNELS.GATEWAY_SET_PORT, port),
    rotateToken: () => ipcRenderer.invoke(IPC_CHANNELS.GATEWAY_ROTATE_TOKEN),
    onStateChanged: (listener) => {
      const wrapped = (_event: Electron.IpcRendererEvent, status: GatewayStatus): void => {
        listener(status);
      };
      ipcRenderer.on(IPC_CHANNELS.GATEWAY_STATE_CHANGED, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.GATEWAY_STATE_CHANGED, wrapped);
      };
    },
  },
};

contextBridge.exposeInMainWorld(IPTV_API_GLOBAL_KEY, api);