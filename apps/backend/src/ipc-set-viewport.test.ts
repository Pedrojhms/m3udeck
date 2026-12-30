import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@m3udeck/contracts';
import type { CatalogService, PlaylistService } from '@m3udeck/core';
import { registerIpcHandlers } from './ipc.js';
import type { IPlayerEngine } from './player-engine.js';

/**
 * B1 (PLAYER-OVERLAY-BE, rodada 1 do review): o handler de
 * `PLAYER_SET_VIEWPORT` descarta chamadas cujo sender seja a webContents da
 * janela Overlay — o HUD mede o próprio layout ao montar e nunca deve mover
 * o mpv (spec item 6: "o mpv nunca é redimensionado quando o HUD aparece/some").
 */

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return { handlers };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      mock.handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => unknown);
    },
  },
  // ipc.ts publica progresso de sync para a janela focada; o binding precisa
  // existir mesmo sem uso neste teste.
  BrowserWindow: {
    getFocusedWindow: (): null => null,
  },
}));

const CHANNEL = IPC_CHANNELS.PLAYER_SET_VIEWPORT;

interface ViewportCall {
  bounds: unknown;
}

function makePlayer(calls: ViewportCall[]): IPlayerEngine {
  return {
    setViewport: (bounds: unknown): Promise<void> => {
      calls.push({ bounds });
      return Promise.resolve();
    },
  } as unknown as IPlayerEngine;
}

/** Janela falsa com webContents identificável (o handler compara sender). */
function fakeWin(webContentsId: number): BrowserWindow {
  return { webContents: { id: webContentsId } } as unknown as BrowserWindow;
}

const VALID_BOUNDS = { x: 10, y: 20, width: 640, height: 360, visible: true };

function register(calls: ViewportCall[], overlayWin: BrowserWindow | null | undefined): void {
  registerIpcHandlers({
    playlists: null as unknown as PlaylistService,
    catalog: null as unknown as CatalogService,
    player: makePlayer(calls),
    // overlay ausente (undefined) ou janela null simulam os casos sem Overlay.
    ...(overlayWin === undefined ? {} : { overlay: { getWindow: () => overlayWin } }),
  });
}

beforeEach(() => {
  mock.handlers.clear();
});

describe('PLAYER_SET_VIEWPORT — descarte da janela Overlay (B1)', () => {
  it('sender da Overlay é descartado: o mpv não é redimensionado pelo HUD', () => {
    const calls: ViewportCall[] = [];
    const overlay = fakeWin(42);
    register(calls, overlay);
    const handler = mock.handlers.get(CHANNEL)!;
    // bounds válidos vindos da Overlay: o handler descarta sem tocar o motor.
    const result = handler({ sender: overlay.webContents }, VALID_BOUNDS);
    expect(result).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('sender de outra janela (principal) repassa os bounds ao motor', () => {
    const calls: ViewportCall[] = [];
    const overlay = fakeWin(42);
    register(calls, overlay);
    const handler = mock.handlers.get(CHANNEL)!;
    handler({ sender: fakeWin(7).webContents }, VALID_BOUNDS);
    expect(calls).toEqual([{ bounds: VALID_BOUNDS }]);
  });

  it('sem overlay injetada (deps antigas) repassa normalmente', () => {
    const calls: ViewportCall[] = [];
    register(calls, undefined);
    const handler = mock.handlers.get(CHANNEL)!;
    handler({ sender: fakeWin(7).webContents }, VALID_BOUNDS);
    expect(calls).toEqual([{ bounds: VALID_BOUNDS }]);
  });

  it('overlay sem janela viva (getWindow null) repassa normalmente', () => {
    const calls: ViewportCall[] = [];
    register(calls, null);
    const handler = mock.handlers.get(CHANNEL)!;
    handler({ sender: fakeWin(7).webContents }, VALID_BOUNDS);
    expect(calls).toEqual([{ bounds: VALID_BOUNDS }]);
  });

  it('bounds inválidos de janela não-Overlay continuam rejeitados', () => {
    const calls: ViewportCall[] = [];
    register(calls, fakeWin(42));
    const handler = mock.handlers.get(CHANNEL)!;
    expect(() => handler({ sender: fakeWin(7).webContents }, { x: 0, y: 0, width: -5 })).toThrow(
      /Viewport inválido/,
    );
    expect(calls).toEqual([]);
  });
});