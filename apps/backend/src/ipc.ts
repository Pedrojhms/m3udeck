import { ipcMain, BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@m3udeck/contracts';
import type {
  CatalogQuery,
  CreatePlaylistSourceInput,
  MediaCategory,
  PlayMediaRequest,
  PlayerViewState,
  PlayerViewportBounds,
  SeekMode,
  UpdatePlaylistSourceInput,
} from '@m3udeck/contracts';
import { CatalogService, PlaylistService } from '@m3udeck/core';
import type { IPlayerEngine } from './player-engine.js';
import type { UpdateService } from './update.js';
import type { GatewayHost } from './gateway-host.js';

export interface IpcDependencies {
  playlists: PlaylistService;
  catalog: CatalogService;
  player: IPlayerEngine;
  /**
   * Serviço de atualização (Marco 4). Opcional: o wiring de `main.ts` é do
   * card T-PKG; sem ele os canais `iptv:update:*` ficam não registrados.
   */
  update?: UpdateService;
  /**
   * Gateway/BFF local (Marco 6, opt-in). Opcional: sem ele os canais
   * `iptv:gateway:*` ficam não registrados e o gateway não sobe.
   */
  gateway?: GatewayHost;
  /**
   * Viewport do mpv (Marco 5/BUG-AUTOUPD): `UPDATE_STATE_CHANGED` é broadcast
   * para todas as janelas principais, pulando esta (ela não tem página).
   * Tipo mínimo — `ElectronViewportHost` satisfaz estruturalmente.
   */
  viewport?: { getWindow(): BrowserWindow | null };
  /**
   * Janela Overlay HUD (PLAYER-OVERLAY-BE, B1): chamadas de
   * `PLAYER_SET_VIEWPORT` cujo sender seja esta janela são descartadas — o
   * HUD mede o próprio layout ao montar e nunca deve mover o mpv (spec
   * item 6). Tipo mínimo — `ElectronOverlayHost` satisfaz estruturalmente.
   */
  overlay?: { getWindow(): BrowserWindow | null };
  /**
   * Janela principal (PLAYER-OVERLAY-FE): destino dos comandos enviados pela
   * Overlay (`PLAYER_OVERLAY_COMMAND`) e do broadcast do estado de view
   * (`PLAYER_VIEW_STATE`). Getter lazy — a janela é criada após o registro.
   */
  getMainWindow?: () => BrowserWindow | null;
}

// ---------------------------------------------------------------- validação
// O renderer é fronteira não confiável: o IPC valida os argumentos em runtime
// antes de chegar ao motor (nitpick 13).

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} inválido`);
  }
  return value;
}

function assertSeekMode(mode: unknown): SeekMode {
  if (mode !== undefined && mode !== 'absolute' && mode !== 'relative') {
    throw new Error('mode de seek inválido');
  }
  return mode ?? 'absolute';
}

function assertTrackType(type: unknown): 'audio' | 'sub' {
  if (type !== 'audio' && type !== 'sub') {
    throw new Error('type de trilha inválido');
  }
  return type;
}

function assertBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${label} inválido`);
  }
  return value;
}

function assertViewportBounds(bounds: unknown): PlayerViewportBounds {
  if (typeof bounds !== 'object' || bounds === null) {
    throw new Error('Viewport inválido');
  }
  const candidate = bounds as Partial<PlayerViewportBounds>;
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    if (typeof candidate[key] !== 'number' || !Number.isFinite(candidate[key])) {
      throw new Error('Viewport inválido');
    }
  }
  if (typeof candidate['visible'] !== 'boolean') {
    throw new Error('Viewport inválido');
  }
  return bounds as PlayerViewportBounds;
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
    playlists.syncSource(sourceId, {
      onProgress: (progress) => {
        // O sync é disparado pela UI: o progresso é publicado para a janela
        // focada (spec do card). Sem janela focada o evento é descartado —
        // o resultado final chega via resolve do invoke.
        BrowserWindow.getFocusedWindow()?.webContents.send(
          IPC_CHANNELS.PLAYLIST_SYNC_PROGRESS,
          progress,
        );
      },
    }),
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
  ipcMain.handle(IPC_CHANNELS.PLAYER_SEEK, (_event, positionSec: unknown, mode?: unknown) =>
    player.seek(assertFiniteNumber(positionSec, 'positionSec'), assertSeekMode(mode)),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_VOLUME, (_event, volume: unknown) =>
    player.setVolume(assertFiniteNumber(volume, 'volume')),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_MUTED, (_event, muted: unknown) =>
    player.setMuted(assertBoolean(muted, 'muted')),
  );
  ipcMain.handle(
    IPC_CHANNELS.PLAYER_SELECT_TRACK,
    (_event, type: unknown, trackId: unknown) =>
      player.selectTrack(
        assertTrackType(type),
        trackId === null ? null : assertFiniteNumber(trackId, 'trackId'),
      ),
  );
  ipcMain.handle(IPC_CHANNELS.PLAYER_SET_VIEWPORT, (event, bounds: unknown) => {
    // B1 (PLAYER-OVERLAY-BE): a Overlay HUD mede o próprio layout ao montar
    // e emite PLAYER_SET_VIEWPORT; o HUD nunca deve mover o mpv (spec item
    // 6) — descarta chamadas cujo sender seja a webContents da janela
    // Overlay. Sem isto o laço bounds→medição→bounds realimenta a si mesmo.
    const overlayWin = deps.overlay?.getWindow() ?? null;
    if (overlayWin !== null && event.sender === overlayWin.webContents) return;
    return player.setViewport(assertViewportBounds(bounds));
  });
  ipcMain.handle(IPC_CHANNELS.PLAYER_GET_STATE, () => player.getState());

  // Overlay HUD (PLAYER-OVERLAY-FE): comando da janela Overlay para a
  // principal + publicação/consulta do estado de view (teatro/tela cheia).
  // O estado é guardado no Main para a Overlay ler ao montar (a janela é
  // criada lazy, depois da principal, e pode nascer a qualquer momento).
  let lastViewState: PlayerViewState = { theater: false, fullscreen: false };
  /** Guarda o estado de view e o broadcasta às janelas com página. */
  const publishViewState = (state: PlayerViewState): void => {
    lastViewState = state;
    // Broadcast para todas as janelas com página (a Overlay recebe; a janela
    // da viewport não tem página e é pulada — mesma regra do broadcast de
    // PLAYER_STATE_CHANGED).
    const viewportWin = deps.viewport?.getWindow() ?? null;
    for (const win of BrowserWindow.getAllWindows()) {
      if (viewportWin !== null && win.id === viewportWin.id) continue;
      win.webContents.send(IPC_CHANNELS.PLAYER_VIEW_STATE, lastViewState);
    }
  };
  /**
   * Sincroniza o DOM da janela principal com o estado de tela cheia do Main
   * (B1-R3): o clique acontece na janela Overlay, então o requestFullscreen
   * do renderer chega ao documento principal sem user activation e pendura;
   * com `userGesture: true` o gesto é simulado, o fullscreenchange dispara e
   * os caminhos existentes (Esc, F, duplo clique, botão de sair) continuam
   * coerentes com a janela.
   */
  const syncRendererFullscreen = (win: BrowserWindow, enter: boolean): void => {
    const script = enter
      ? 'document.querySelector(".player-stage")?.requestFullscreen()'
      : 'document.exitFullscreen()';
    void win.webContents
      .executeJavaScript(script, true)
      .catch((error: unknown) => {
        console.error('[ipc] sincronia de tela cheia falhou:', error);
      });
  };
  /**
   * Alterna a tela cheia da janela principal e sincroniza o DOM quando a
   * transição terminar. Pedir fullscreen em plena transição descarta o
   * render frame (probe Electron), por isso a sync espera o evento
   * enter/leave-full-screen da própria janela. Os nomes do evento são
   * ramificados com literais: a união `'enter-full-screen' |
   * 'leave-full-screen'` não casa nenhuma sobrecarga de `once`/
   * `removeListener` (TS2769, B1-R4). Retorna `false` se o
   * `setFullScreen` lançou — nesse caso o estado NÃO é publicado (N1:
   * publicar o estado pretendido mentiria para a UI).
   */
  const toggleMainFullscreen = (win: BrowserWindow, next: boolean): boolean => {
    const onFull = (): void => syncRendererFullscreen(win, next);
    if (next) {
      win.once('enter-full-screen', onFull);
    } else {
      win.once('leave-full-screen', onFull);
    }
    try {
      win.setFullScreen(next);
    } catch (error) {
      if (next) {
        win.removeListener('enter-full-screen', onFull);
      } else {
        win.removeListener('leave-full-screen', onFull);
      }
      console.error('[ipc] setFullScreen falhou:', error);
      return false;
    }
    return true;
  };
  ipcMain.handle(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND, (event, command: unknown) => {
    if (
      command !== 'toggle-theater' &&
      command !== 'toggle-fullscreen' &&
      command !== 'exit-fullscreen'
    ) {
      throw new Error('Comando de overlay inválido');
    }
    // Só a janela Overlay envia comandos; a principal apenas os recebe.
    const overlayWin = deps.overlay?.getWindow() ?? null;
    if (overlayWin !== null && event.sender !== overlayWin.webContents) return;
    const mainWindow = deps.getMainWindow?.() ?? null;
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    if (command === 'toggle-fullscreen') {
      // B1-R3: a tela cheia é alternada pelo próprio Main — o setFullScreen
      // do BrowserWindow não exige user activation (o requestFullscreen do
      // renderer pendura sem gesto, pois o clique é na janela Overlay). O
      // DOM da principal é sincronizado ao fim da transição para o estado da
      // UI (fullscreenchange → ícones, controles, estado de view publicado).
      const next = !mainWindow.isFullScreen();
      if (toggleMainFullscreen(mainWindow, next)) {
        publishViewState({ ...lastViewState, fullscreen: next });
      }
      return;
    }
    if (command === 'exit-fullscreen') {
      // Sem a janela cheia não há o que sair — evita sincronia à toa.
      if (!mainWindow.isFullScreen()) return;
      if (toggleMainFullscreen(mainWindow, false)) {
        publishViewState({ ...lastViewState, fullscreen: false });
      }
      return;
    }
    // toggle-theater: estado puro de UI da janela principal, sem gesto —
    // segue repassado ao renderer.
    mainWindow.webContents.send(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND, command);
  });
  ipcMain.handle(IPC_CHANNELS.PLAYER_VIEW_STATE, (_event, state: unknown) => {
    if (typeof state !== 'object' || state === null) throw new Error('Estado de view inválido');
    const candidate = state as Partial<PlayerViewState>;
    const next: PlayerViewState = {
      theater: candidate.theater === true,
      fullscreen: candidate.fullscreen === true,
    };
    publishViewState(next);
    // B3-R4: o renderer publica o estado derivado do DOM (fullscreenchange).
    // Se ele saiu da tela cheia por conta própria (F/Esc na janela principal,
    // exitFullscreen) mas a janela do Main ainda está cheia, sincroniza de
    // volta — sem isto a janela fica cheia com o ícone de "entrar" na UI. O
    // caminho inverso (Main sai e publica) já tem a janela não-cheia no
    // momento da publicação, então o guard não repete o setFullScreen.
    const mainWindow = deps.getMainWindow?.() ?? null;
    if (
      mainWindow !== null &&
      !mainWindow.isDestroyed() &&
      !next.fullscreen &&
      mainWindow.isFullScreen()
    ) {
      try {
        mainWindow.setFullScreen(false);
      } catch (error) {
        console.error('[ipc] sync de saída da tela cheia falhou:', error);
      }
    }
  });
  ipcMain.handle(IPC_CHANNELS.PLAYER_GET_VIEW_STATE, () => ({ ...lastViewState }));

  // Update (Marco 4): canais registrados apenas quando o serviço é injetado
  // (o wiring de main.ts é do card T-PKG). O estado é publicado para a janela
  // focada — mesmo destino do progresso de sync; sem janela focada o evento é
  // descartado e o resultado final chega via resolve do invoke.
  const update = deps.update;
  if (update !== undefined) {
    update.setEmitter((event) => {
      // Broadcast para todas as janelas abertas — a janela focada pode ser
      // qualquer uma (a viewport do mpv também recebe foco), então enviar só
      // para a focada perdia o evento nas demais (BUG-AUTOUPD-BE). A janela
      // da viewport não tem página: é pulada (mesma regra de PLAYER_STATE_CHANGED).
      const viewportWin = deps.viewport?.getWindow() ?? null;
      for (const win of BrowserWindow.getAllWindows()) {
        if (viewportWin !== null && win.id === viewportWin.id) continue;
        win.webContents.send(IPC_CHANNELS.UPDATE_STATE_CHANGED, event);
      }
    });
    ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, () => update.check());
    ipcMain.handle(IPC_CHANNELS.UPDATE_GET_STATE, () => update.getState());
    ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, () => update.install());
    ipcMain.handle(IPC_CHANNELS.UPDATE_OPEN_RELEASE, () => update.openReleasePage());
  }

  // Gateway/BFF (Marco 6, opt-in): canais registrados apenas quando o host é
  // injetado. O estado é broadcast para todas as janelas (a UI de Configurações
  // pode não estar focada; a viewport do mpv não tem página de gateway).
  const gateway = deps.gateway;
  if (gateway !== undefined) {
    gateway.onStateChanged((status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IPC_CHANNELS.GATEWAY_STATE_CHANGED, status);
      }
    });
    ipcMain.handle(IPC_CHANNELS.GATEWAY_GET_STATUS, () => gateway.getStatus());
    ipcMain.handle(IPC_CHANNELS.GATEWAY_SET_ENABLED, (_event, enabled: unknown) =>
      gateway.setEnabled(assertBoolean(enabled, 'enabled')),
    );
    ipcMain.handle(IPC_CHANNELS.GATEWAY_SET_PORT, (_event, port: unknown) => {
      if (typeof port !== 'number' || !Number.isInteger(port)) {
        throw new Error('porta inválida');
      }
      return gateway.setPort(port);
    });
    ipcMain.handle(IPC_CHANNELS.GATEWAY_ROTATE_TOKEN, () => gateway.rotateToken());
  }
}