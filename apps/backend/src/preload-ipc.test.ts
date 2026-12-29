import { describe, expect, it, vi } from 'vitest';
import type { IptvBridgeApi } from '@iptv/contracts';
import type { CatalogService } from './catalog.js';
import { registerIpcHandlers } from './ipc.js';
import type { IPlayerEngine } from './player-engine.js';
import type { PlaylistService } from './playlists.js';

/**
 * Integração preload ↔ IPC: o preload real é carregado contra um `electron`
 * mockado, os handlers reais de `ipc.ts` são registrados contra um motor fake
 * e cada chamada da API exposta atravessa invoke → handle → player.
 *
 * Foco do NB-1 (rodada 3): o contrato (`packages/contracts/src/ipc.ts:95`)
 * declara `seek(positionSec, mode?)`; o preload precisa repassar o `mode` —
 * antes da correção ele descartava o segundo argumento e o seek relativo do
 * renderer virava absolute (o typecheck não pega arity menor).
 */

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const invokes: unknown[][] = [];
  let exposed: unknown = null;
  return {
    handlers,
    invokes,
    setExposed: (api: unknown): void => {
      exposed = api;
    },
    getExposed: (): unknown => exposed,
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      mock.handlers.set(channel, handler);
    },
  },
  // ipc.ts publica progresso de sync para a janela focada; neste teste o
  // handler de sync não é invocado, mas o binding precisa existir.
  BrowserWindow: {
    getFocusedWindow: (): null => null,
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]): Promise<unknown> => {
      mock.invokes.push([channel, ...args]);
      const handler = mock.handlers.get(channel);
      if (handler === undefined) {
        return Promise.reject(new Error(`handler ausente: ${channel}`));
      }
      // o Electron entrega o evento IPC como primeiro argumento do handler
      return Promise.resolve(handler({}, ...args));
    },
    on: (): void => undefined,
    removeListener: (): void => undefined,
  },
  contextBridge: {
    exposeInMainWorld: (_key: string, api: unknown): void => {
      mock.setExposed(api);
    },
  },
}));

// efeito colateral do import: o preload expõe `iptvApi` no contextBridge mockado
import './preload.cts';

interface SeekCall {
  positionSec: number;
  mode: 'absolute' | 'relative';
}

function makePlayer(seekCalls: SeekCall[]): IPlayerEngine {
  return {
    seek: (positionSec: number, mode: 'absolute' | 'relative' = 'absolute'): Promise<void> => {
      seekCalls.push({ positionSec, mode });
      return Promise.resolve();
    },
  } as unknown as IPlayerEngine;
}

describe('preload ↔ IPC (seek repassa o mode — NB-1)', () => {
  it('seek com mode chega ao motor como relativo; sem mode como absolute', async () => {
    const seekCalls: SeekCall[] = [];
    registerIpcHandlers({
      playlists: null as unknown as PlaylistService,
      catalog: null as unknown as CatalogService,
      player: makePlayer(seekCalls),
    });
    const api = mock.getExposed() as IptvBridgeApi;
    await api.player.seek(-10, 'relative');
    await api.player.seek(30);
    // o preload enviou os argumentos crus pelo canal certo:
    expect(mock.invokes).toEqual([
      ['iptv:player:seek', -10, 'relative'],
      ['iptv:player:seek', 30, undefined],
    ]);
    // o handler IPC do Main entregou ao motor o mode correto:
    expect(seekCalls).toEqual([
      { positionSec: -10, mode: 'relative' },
      { positionSec: 30, mode: 'absolute' },
    ]);
  });
});