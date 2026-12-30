import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@m3udeck/contracts';
import type { CatalogService, PlaylistService } from '@m3udeck/core';
import { registerIpcHandlers } from './ipc.js';
import type { GatewayHost } from './gateway-host.js';
import type { IPlayerEngine } from './player-engine.js';

// Regression tests for the PLAYER_OVERLAY_COMMAND handler (B1-R3): the
// overlay's fullscreen commands are executed by the Main process itself —
// BrowserWindow.setFullScreen needs no user activation, while the renderer's
// requestFullscreen would pend forever because the click happened in the
// overlay window. The main window's DOM is then synced via executeJavaScript
// with userGesture once the window transition finishes (enter/leave-full-
// screen), and errors are logged instead of swallowed.
const mock = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return { handlers, windows: [] as unknown[] };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      mock.handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => unknown);
    },
  },
  BrowserWindow: {
    getFocusedWindow: (): null => null,
    getAllWindows: (): unknown[] => mock.windows,
  },
}));

interface FakeWebContents {
  id: number;
  send: (channel: string, payload?: unknown) => void;
  executeJavaScript: Mock<(script: string, userGesture?: boolean) => Promise<unknown>>;
}

/** Janela falsa com a superfície usada pelo handler (EventEmitter como o
 *  BrowserWindow real: setFullScreen dispara enter/leave-full-screen). */
class FakeWin extends EventEmitter {
  declare readonly id: number;
  private full: boolean;
  setFullScreen: (value: boolean) => void;
  isDestroyed: () => boolean;
  readonly webContents: FakeWebContents;

  constructor(id: number, full = false) {
    super();
    this.id = id;
    this.full = full;
    this.setFullScreen = vi.fn((value: boolean): void => {
      this.full = value;
      this.emit(value ? 'enter-full-screen' : 'leave-full-screen');
    });
    this.isDestroyed = (): boolean => false;
    this.webContents = {
      id,
      send: vi.fn(),
      executeJavaScript: vi.fn(() => Promise.resolve()),
    };
  }

  isFullScreen(): boolean {
    return this.full;
  }
}

const catalog = {
  listChannels: vi.fn(),
  listGroups: vi.fn(),
  getCatalogMeta: vi.fn(),
  getLiveStreamUrl: vi.fn(),
  getEpg: vi.fn(),
} as unknown as CatalogService;
const playlists = {
  listSources: vi.fn(),
  upsertSource: vi.fn(),
  removeSource: vi.fn(),
  listPlaylists: vi.fn(),
  createPlaylist: vi.fn(),
  renamePlaylist: vi.fn(),
  removePlaylist: vi.fn(),
  assignChannel: vi.fn(),
  unassignChannel: vi.fn(),
  reorderChannels: vi.fn(),
} as unknown as PlaylistService;
const player = {
  getState: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  stop: vi.fn(),
  seekBy: vi.fn(),
  setVolume: vi.fn(),
  getMediaInfo: vi.fn(),
  setViewport: vi.fn(),
} as unknown as IPlayerEngine;

interface SetupOptions {
  mainIsFullScreen?: boolean;
  mainWindow?: FakeWin | null;
  executeJavaScript?: (script: string, userGesture?: boolean) => Promise<unknown>;
}

/**
 * Registra os handlers com janelas falsas. As sobrecargas narrowing do
 * `mainWin`: com `mainWindow: null` explícito ele é `null`; nos demais casos
 * é sempre `FakeWin` (os testes acessam seus mocks sem checagem de nulo).
 */
function setup(options: SetupOptions & { mainWindow: null }): {
  overlayWin: FakeWin;
  mainWin: null;
  command: (command: unknown) => unknown;
};
function setup(options?: SetupOptions): {
  overlayWin: FakeWin;
  mainWin: FakeWin;
  command: (command: unknown) => unknown;
};
function setup(options?: SetupOptions): {
  overlayWin: FakeWin;
  mainWin: FakeWin | null;
  command: (command: unknown) => unknown;
} {
  const explicitNull = options != null && 'mainWindow' in options && options.mainWindow === null;
  const mainWin: FakeWin | null = explicitNull
    ? null
    : (options?.mainWindow ?? new FakeWin(1, options?.mainIsFullScreen ?? false));
  const overlayWin = new FakeWin(2);
  if (mainWin !== null && options?.executeJavaScript) {
    mainWin.webContents.executeJavaScript = vi.fn(options.executeJavaScript);
  }
  mock.windows = mainWin === null ? [overlayWin] : [mainWin, overlayWin];
  registerIpcHandlers({
    catalog,
    playlists,
    player,
    // GatewayHost é classe com membros privados — literal nunca a satisfaz
    // estruturalmente; o handler só chama onStateChanged no registro (mesmo
    // padrão de cast do ipc-set-viewport.test.ts).
    gateway: { onStateChanged: vi.fn(() => undefined) } as unknown as GatewayHost,
    overlay: { getWindow: () => overlayWin as unknown as BrowserWindow },
    viewport: { getWindow: () => null },
    getMainWindow: () => (mainWin as unknown as BrowserWindow) ?? null,
  });
  const command = (value: unknown): unknown => {
    const handler = mock.handlers.get(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND);
    if (!handler) throw new Error('handler não registrado');
    return handler({ sender: overlayWin.webContents }, value);
  };
  return { overlayWin, mainWin, command };
}

const firstJsCall = (win: FakeWin): [string, boolean] =>
  win.webContents.executeJavaScript.mock.calls[0] as [string, boolean];

describe('ipc — PLAYER_OVERLAY_COMMAND (B1-R3: tela cheia no Main)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.handlers.clear();
    mock.windows = [];
  });

  it('toggle-fullscreen entra em tela cheia pelo Main e sincroniza o DOM da principal', () => {
    const { mainWin, command } = setup();
    command('toggle-fullscreen');
    expect(mainWin.setFullScreen).toHaveBeenCalledWith(true);
    // A sync do DOM roda no enter-full-screen da janela (fim da transição).
    expect(mainWin.webContents.executeJavaScript).toHaveBeenCalledTimes(1);
    const [script, userGesture] = firstJsCall(mainWin);
    expect(script).toContain('requestFullscreen');
    expect(userGesture).toBe(true);
    // O comando não é mais repassado ao renderer — o Main o executa.
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.PLAYER_OVERLAY_COMMAND,
      'toggle-fullscreen',
    );
    // O novo estado de view é publicado para as janelas com página.
    expect(mainWin.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.PLAYER_VIEW_STATE, {
      theater: false,
      fullscreen: true,
    });
  });

  it('toggle-fullscreen com a janela já cheia sai da tela cheia', () => {
    const { mainWin, command } = setup({ mainIsFullScreen: true });
    command('toggle-fullscreen');
    expect(mainWin.setFullScreen).toHaveBeenCalledWith(false);
    const [script, userGesture] = firstJsCall(mainWin);
    expect(script).toContain('exitFullscreen');
    expect(userGesture).toBe(true);
  });

  it('exit-fullscreen só age com a janela cheia', () => {
    const idle = setup();
    idle.command('exit-fullscreen');
    expect(idle.mainWin.setFullScreen).not.toHaveBeenCalled();
    expect(idle.mainWin.webContents.executeJavaScript).not.toHaveBeenCalled();

    const full = setup({ mainIsFullScreen: true });
    full.command('exit-fullscreen');
    expect(full.mainWin.setFullScreen).toHaveBeenCalledWith(false);
    expect(full.mainWin.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.PLAYER_VIEW_STATE, {
      theater: false,
      fullscreen: false,
    });
  });

  it('B3-R4: view state publicado com fullscreen:false tira a janela que ainda está cheia', () => {
    // O renderer saiu da tela cheia por conta própria (F/Esc na janela
    // principal) mas a janela do Main continua cheia — o Main sincroniza.
    const { mainWin } = setup({ mainIsFullScreen: true });
    const handler = mock.handlers.get(IPC_CHANNELS.PLAYER_VIEW_STATE);
    if (!handler) throw new Error('handler não registrado');
    handler({ sender: mainWin.webContents }, { theater: false, fullscreen: false });
    expect(mainWin.setFullScreen).toHaveBeenCalledWith(false);
    // O DOM já saiu do fullscreen (foi ele quem publicou) — não há sync a
    // fazer; o guard só tira a tela cheia da janela.
    expect(mainWin.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('B3-R4: fullscreen:true publicado ou janela já não-cheia não chamam setFullScreen', () => {
    const cheia = setup({ mainIsFullScreen: true });
    const handlerCheia = mock.handlers.get(IPC_CHANNELS.PLAYER_VIEW_STATE);
    if (!handlerCheia) throw new Error('handler não registrado');
    handlerCheia({ sender: cheia.mainWin.webContents }, { theater: true, fullscreen: true });
    expect(cheia.mainWin.setFullScreen).not.toHaveBeenCalled();

    const livre = setup();
    const handlerLivre = mock.handlers.get(IPC_CHANNELS.PLAYER_VIEW_STATE);
    if (!handlerLivre) throw new Error('handler não registrado');
    handlerLivre({ sender: livre.mainWin.webContents }, { theater: false, fullscreen: false });
    expect(livre.mainWin.setFullScreen).not.toHaveBeenCalled();
  });

  it('toggle-theater segue repassado ao renderer (estado puro de UI)', () => {
    const { mainWin, command } = setup();
    command('toggle-theater');
    expect(mainWin.webContents.send).toHaveBeenCalledWith(
      IPC_CHANNELS.PLAYER_OVERLAY_COMMAND,
      'toggle-theater',
    );
    expect(mainWin.setFullScreen).not.toHaveBeenCalled();
    expect(mainWin.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('descarta comando cujo remetente não é a janela Overlay', () => {
    const { mainWin } = setup();
    const handler = mock.handlers.get(IPC_CHANNELS.PLAYER_OVERLAY_COMMAND);
    if (!handler) throw new Error('handler não registrado');
    handler({ sender: mainWin.webContents }, 'toggle-fullscreen');
    expect(mainWin.setFullScreen).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
  });

  it('falha do setFullScreen é logada, não engolida (e não sincroniza)', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mainWin = new FakeWin(1);
    mainWin.setFullScreen = (): void => {
      throw new Error('nope');
    };
    const { command } = setup({ mainWindow: mainWin });
    command('toggle-fullscreen');
    expect(errorSpy).toHaveBeenCalled();
    // Sem a transição da janela não há sync de DOM; em falha o estado não é
    // publicado (N1 — publicar o estado pretendido mentiria para a UI).
    expect(mainWin.webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.PLAYER_VIEW_STATE,
      expect.anything(),
    );
    errorSpy.mockRestore();
  });

  it('rejeição do executeJavaScript é logada, não engolida', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { command } = setup({
      executeJavaScript: () => Promise.reject(new Error('sem gesto')),
    });
    command('toggle-fullscreen');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('rejeita comando inválido e ignora sem janela principal', () => {
    const { command } = setup();
    expect(() => command('explodir')).toThrow('Comando de overlay inválido');

    const semJanela = setup({ mainWindow: null });
    expect(() => semJanela.command('toggle-fullscreen')).not.toThrow();
    expect(() => semJanela.command('toggle-theater')).not.toThrow();
  });
});