import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlayerState, PlayerViewportBounds } from '@iptv/contracts';
import { MISSING_BINARY_MESSAGE, MpvPlayerEngine, type IPlayerEngine } from './player-engine.js';
import { MpvIpcClient, type IpcClient, type IpcEvent } from './mpv-ipc.js';
import type { SpawnOptions, SpawnedProcess } from './spawn.js';
import { Store } from './store.js';
import type { ViewportHost } from './viewport-host.js';

type CloseListener = (code: number | null, signal: string | null) => void;

/** Servidor mpv falso: speaks o protocolo JSON IPC num named pipe real. */
class FakeMpvServer {
  readonly commands: unknown[][] = [];
  trackList: unknown[] = [];
  duration: number | null = null;
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();

  constructor(readonly pipeName: string) {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line.length > 0) this.handleLine(line, socket);
          index = buffer.indexOf('\n');
        }
      });
    });
    this.server.listen(this.pipeName);
  }

  private handleLine(line: string, socket: net.Socket): void {
    const parsed = JSON.parse(line) as { command?: unknown[]; request_id?: number };
    if (parsed.command === undefined) return;
    this.commands.push(parsed.command);
    const reply: Record<string, unknown> = { request_id: parsed.request_id, error: 'success' };
    if (parsed.command[0] === 'get_property' && parsed.command[1] === 'track-list') {
      reply['data'] = this.trackList;
    } else if (parsed.command[0] === 'get_property' && parsed.command[1] === 'duration') {
      reply['data'] = this.duration;
    }
    socket.write(`${JSON.stringify(reply)}\n`);
  }

  pushEvent(event: Record<string, unknown>): void {
    const payload = `${JSON.stringify(event)}\n`;
    for (const socket of this.sockets) socket.write(payload);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

interface FakeProcessControl {
  proc: SpawnedProcess;
  emitError(error: Error): void;
  emitClose(): void;
  readonly killed: boolean;
}

function makeFakeProcess(): FakeProcessControl {
  const closeListeners: CloseListener[] = [];
  const errorListeners: ((error: Error) => void)[] = [];
  let killed = false;
  const proc: SpawnedProcess = {
    stdout: null,
    kill: () => {
      if (killed) return;
      killed = true;
      queueMicrotask(() => {
        for (const cb of closeListeners) cb(null, 'SIGTERM');
      });
    },
    on: (event, listener) => {
      if (event === 'close') closeListeners.push(listener as CloseListener);
      else errorListeners.push(listener as (error: Error) => void);
    },
  };
  return {
    proc,
    emitError: (error) => {
      for (const cb of errorListeners) cb(error);
    },
    emitClose: () => {
      for (const cb of closeListeners) cb(null, null);
    },
    get killed() {
      return killed;
    },
  };
}

function versionProcess(): SpawnedProcess {
  const closeListeners: CloseListener[] = [];
  const stdout = Readable.from(['mpv 0.39.0\n']);
  stdout.on('end', () => {
    for (const cb of closeListeners) cb(0, null);
  });
  return {
    stdout,
    kill: () => undefined,
    on: (event: 'error' | 'close', listener: ((error: Error) => void) | CloseListener) => {
      if (event === 'close') {
        closeListeners.push(listener as CloseListener);
      }
    },
  };
}

class FakeViewportHost implements ViewportHost {
  readonly hwnd = 4242;
  readonly bounds: PlayerViewportBounds[] = [];
  destroyed = false;

  ensure(): number {
    return this.hwnd;
  }
  setBounds(bounds: PlayerViewportBounds): void {
    this.bounds.push({ ...bounds });
  }
  destroy(): void {
    this.destroyed = true;
  }
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

interface Harness {
  engine: IPlayerEngine;
  store: Store;
  viewport: FakeViewportHost;
  spawnCalls: SpawnCall[];
  servers: FakeMpvServer[];
  processes: FakeProcessControl[];
  lastServer(): FakeMpvServer;
  lastProcess(): FakeProcessControl;
  cleanup(): Promise<void>;
}

let harnessSeq = 0;
const activeHarnesses: Harness[] = [];

function makeHarness(options?: { withBinary?: boolean }): Harness {
  harnessSeq += 1;
  const dir = mkdtempSync(path.join(tmpdir(), `iptv-engine-${process.pid}-${harnessSeq}-`));
  const resourcesDir = mkdtempSync(path.join(tmpdir(), `iptv-resources-${process.pid}-${harnessSeq}-`));
  if (options?.withBinary !== false) {
    mkdirSync(path.join(resourcesDir, 'bin', 'mpv'), { recursive: true });
    writeFileSync(path.join(resourcesDir, 'bin', 'mpv', 'mpv.exe'), 'fake-mpv');
  }
  const store = new Store(dir);
  const viewport = new FakeViewportHost();
  const spawnCalls: SpawnCall[] = [];
  const servers: FakeMpvServer[] = [];
  const processes: FakeProcessControl[] = [];

  const spawn = (command: string, args: readonly string[], opts: SpawnOptions): SpawnedProcess => {
    spawnCalls.push({ command, args: [...args], options: { ...opts } });
    if (args[0] === '--version') return versionProcess();
    const pipeArg = args.find((arg) => arg.startsWith('--input-ipc-server='));
    const pipeName = pipeArg === undefined ? `\\\\.\\pipe\\iptv-fake-${harnessSeq}` : pipeArg.slice('--input-ipc-server='.length);
    const server = new FakeMpvServer(pipeName);
    servers.push(server);
    const control = makeFakeProcess();
    processes.push(control);
    return control.proc;
  };

  const connectPipe = (pipeName: string): IpcClient => {
    const inner = new MpvIpcClient(pipeName);
    return {
      connect: async () => {
        let lastError: unknown;
        for (let attempt = 0; attempt < 25; attempt += 1) {
          try {
            await inner.connect();
            return;
          } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        throw lastError;
      },
      send: (command) => inner.send(command),
      onEvent: (listener: (event: IpcEvent) => void) => inner.onEvent(listener),
      close: () => inner.close(),
      get connected() {
        return inner.connected;
      },
    };
  };

  const engine = new MpvPlayerEngine({
    store,
    resourcesDirs: [resourcesDir],
    viewport,
    env: { PATH: '' },
    spawn,
    connectPipe,
  });

  const harness: Harness = {
    engine,
    store,
    viewport,
    spawnCalls,
    servers,
    processes,
    lastServer: () => servers[servers.length - 1]!,
    lastProcess: () => processes[processes.length - 1]!,
    cleanup: async () => {
      for (const server of servers) await server.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(resourcesDir, { recursive: true, force: true });
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.cleanup();
  }
});

async function playAndLoad(h: Harness, url = 'https://stream.example/live.ts'): Promise<FakeMpvServer> {
  await h.engine.play({ itemId: 'item-1', title: 'Canal Um', streamUrl: url });
  const server = h.lastServer();
  server.pushEvent({ event: 'file-loaded' });
  await vi.waitFor(() => {
    expect(h.engine.getState().status).toBe('playing');
  });
  return server;
}

/** SpawnCalls do processo de reprodução (exclui o probe `--version`). */
function playerSpawns(h: Harness): SpawnCall[] {
  return h.spawnCalls.filter((call) => call.args[0] !== '--version');
}

describe('MpvPlayerEngine — descoberta do binário', () => {
  it('encontra mpv.exe em resources/bin/mpv e reporta versão', async () => {
    const h = makeHarness();
    await vi.waitFor(() => {
      expect(h.engine.getDiagnostics().version).toBe('mpv 0.39.0');
    });
    const state = h.engine.getState();
    expect(state.status).toBe('idle');
    expect(state.engineBinaryPath).toContain('mpv.exe');
    expect(h.engine.getDiagnostics().available).toBe(true);
    expect(h.engine.getDiagnostics().errorMessage).toBeNull();
  });

  it('sem binário: estado missing_binary, play rejeita', async () => {
    const h = makeHarness({ withBinary: false });
    expect(h.engine.getState().status).toBe('missing_binary');
    const diagnostics = h.engine.getDiagnostics();
    expect(diagnostics.available).toBe(false);
    expect(diagnostics.errorMessage).toBe(MISSING_BINARY_MESSAGE);
    await expect(
      h.engine.play({ itemId: 'x', title: 'X', streamUrl: 'https://a.b/c.ts' }),
    ).rejects.toThrow(MISSING_BINARY_MESSAGE);
  });

  it('setBinaryPath persiste settings e volta para idle', async () => {
    const h = makeHarness({ withBinary: false });
    const configured = path.join(tmpdir(), `iptv-configured-${process.pid}.exe`);
    writeFileSync(configured, 'fake');
    try {
      const diagnostics = await h.engine.setBinaryPath(configured);
      expect(diagnostics.available).toBe(true);
      expect(diagnostics.binaryPath).toBe(configured);
      expect(h.engine.getState().status).toBe('idle');
      expect(h.store.loadSettings().mpvBinaryPath).toBe(configured);
    } finally {
      rmSync(configured, { force: true });
    }
  });
});

describe('MpvPlayerEngine — play e spawn seguro', () => {
  it('spawna mpv com shell:false, --wid, named pipe e flags do ADR', async () => {
    const h = makeHarness();
    await h.engine.play({
      itemId: 'item-1',
      title: 'Canal Um',
      streamUrl: 'https://stream.example/live.ts',
      headers: { userAgent: 'IPTV/1.0', referrer: 'https://ref.example' },
      startPositionSec: 30,
    });
    expect(playerSpawns(h)).toHaveLength(1);
    const call = playerSpawns(h)[0]!;
    expect(call.options.shell).toBe(false);
    expect(call.command).toContain('mpv.exe');
    expect(call.args).toContain(`--wid=${h.viewport.hwnd}`);
    expect(call.args.some((arg) => arg.startsWith('--input-ipc-server=\\\\.\\pipe\\iptv-player-mpv-'))).toBe(true);
    expect(call.args).toContain('--hwdec=auto-safe');
    expect(call.args).toContain('--osc=no');
    expect(call.args).toContain('--idle=yes');
    expect(call.args).toContain('--http-header-fields=User-Agent: IPTV/1.0,Referer: https://ref.example');
    const server = h.lastServer();
    expect(server.commands).toContainEqual(['loadfile', 'https://stream.example/live.ts', 'replace', { start: 30 }]);
  });

  it('estado vai para loading e depois playing com file-loaded', async () => {
    const h = makeHarness();
    await h.engine.play({ itemId: 'item-1', title: 'Canal Um', streamUrl: 'https://a.b/c.ts' });
    expect(h.engine.getState().status).toBe('loading');
    expect(h.engine.getState().currentItemId).toBe('item-1');
    h.lastServer().pushEvent({ event: 'file-loaded' });
    await vi.waitFor(() => {
      expect(h.engine.getState().status).toBe('playing');
    });
  });

  it('rejeita URLs iniciadas por "-" e esquemas fora da allowlist', async () => {
    const h = makeHarness();
    await expect(h.engine.play({ itemId: 'x', title: 'X', streamUrl: '-noconfig' })).rejects.toThrow(
      /iniciar com "-"$/,
    );
    await expect(h.engine.play({ itemId: 'x', title: 'X', streamUrl: 'ftp://a.b/c' })).rejects.toThrow(
      /Esquema de stream não permitido/,
    );
    expect(playerSpawns(h)).toHaveLength(0);
  });

  it('headers diferentes reiniciam o processo mpv', async () => {
    const h = makeHarness();
    await playAndLoad(h);
    const firstServer = h.lastServer();
    const firstProcess = h.lastProcess();
    await h.engine.play({
      itemId: 'item-2',
      title: 'Dois',
      streamUrl: 'https://a.b/d.ts',
      headers: { userAgent: 'Outro/2.0' },
    });
    expect(playerSpawns(h)).toHaveLength(2);
    expect(playerSpawns(h)[1]!.args).toContain('--http-header-fields=User-Agent: Outro/2.0');
    expect(firstProcess.killed).toBe(true);
    expect(firstServer.commands).toContainEqual(['quit']);
    const secondServer = h.lastServer();
    expect(secondServer.commands).toContainEqual(['loadfile', 'https://a.b/d.ts', 'replace']);
  });
});

describe('MpvPlayerEngine — controles', () => {
  it('pause e resume enviam set_property e alternam estado', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    await h.engine.pause();
    expect(server.commands).toContainEqual(['set_property', 'pause', true]);
    expect(h.engine.getState().status).toBe('paused');
    await h.engine.resume();
    expect(server.commands).toContainEqual(['set_property', 'pause', false]);
    expect(h.engine.getState().status).toBe('playing');
  });

  it('seek valida posição e envia comando absolute', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    await expect(h.engine.seek(-1)).rejects.toThrow('Posição de seek inválida');
    await expect(h.engine.seek(Number.NaN)).rejects.toThrow('Posição de seek inválida');
    await h.engine.seek(90);
    expect(server.commands).toContainEqual(['seek', 90, 'absolute']);
    expect(h.engine.getState().positionSec).toBe(90);
  });

  it('volume é clampado em 0..100 e mute é enviado', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    await h.engine.setVolume(150);
    expect(h.engine.getState().volume).toBe(100);
    expect(server.commands).toContainEqual(['set_property', 'volume', 100]);
    await h.engine.setVolume(-5);
    expect(h.engine.getState().volume).toBe(0);
    await h.engine.setMuted(true);
    expect(h.engine.getState().muted).toBe(true);
    expect(server.commands).toContainEqual(['set_property', 'mute', true]);
    await expect(h.engine.setVolume(Number.NaN)).rejects.toThrow('Volume inválido');
  });

  it('selectTrack marca apenas o tipo solicitado e preserva o outro', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    server.trackList = [
      { id: 1, type: 'audio', title: 'Pt-BR', selected: true },
      { id: 2, type: 'sub', title: 'Legendas', selected: true },
    ];
    server.pushEvent({ event: 'file-loaded' });
    await vi.waitFor(() => {
      expect(h.engine.getState().tracks).toHaveLength(2);
    });
    await h.engine.selectTrack('audio', null);
    expect(server.commands).toContainEqual(['set_property', 'aid', -1]);
    const tracks = h.engine.getState().tracks;
    expect(tracks.find((track) => track.type === 'audio')?.selected).toBe(false);
    expect(tracks.find((track) => track.type === 'sub')?.selected).toBe(true);
    await h.engine.selectTrack('sub', 2);
    expect(server.commands).toContainEqual(['set_property', 'sid', 2]);
    expect(h.engine.getState().tracks.find((track) => track.type === 'sub')?.selected).toBe(true);
  });

  it('setViewport valida e repassa para a viewport host', async () => {
    const h = makeHarness();
    const bounds: PlayerViewportBounds = { x: 10, y: 20, width: 640, height: 360, visible: true };
    await h.engine.setViewport(bounds);
    expect(h.viewport.bounds).toEqual([bounds]);
    await expect(
      h.engine.setViewport({ x: 0, y: 0, width: -5, height: 100, visible: true }),
    ).rejects.toThrow('Viewport inválido');
    await expect(
      h.engine.setViewport({ x: 0, y: 0, width: 100, height: 100, visible: false }),
    ).resolves.toBeUndefined();
    expect(h.viewport.bounds).toHaveLength(2);
  });
});

describe('MpvPlayerEngine — eventos e histórico', () => {
  it('eventos de propriedade atualizam estado (pause, duration, volume, mute, time-pos)', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    server.pushEvent({ event: 'property-change', name: 'duration', data: 300 });
    server.pushEvent({ event: 'property-change', name: 'volume', data: 42 });
    server.pushEvent({ event: 'property-change', name: 'mute', data: true });
    server.pushEvent({ event: 'property-change', name: 'time-pos', data: 12.7 });
    server.pushEvent({ event: 'property-change', name: 'pause', data: true });
    await vi.waitFor(() => {
      const state = h.engine.getState();
      expect(state.durationSec).toBe(300);
      expect(state.volume).toBe(42);
      expect(state.muted).toBe(true);
      expect(state.positionSec).toBe(12.7);
      expect(state.status).toBe('paused');
    });
  });

  it('stop grava histórico com a posição atual e volta para idle', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    server.pushEvent({ event: 'property-change', name: 'time-pos', data: 65.4 });
    await vi.waitFor(() => {
      expect(h.engine.getState().positionSec).toBe(65.4);
    });
    await h.engine.stop();
    expect(server.commands).toContainEqual(['stop']);
    const history = h.store.loadHistory();
    expect(history['item-1']?.lastPositionSec).toBe(65);
    expect(history['item-1']?.lastWatchedAt).toBeTruthy();
    const state = h.engine.getState();
    expect(state.status).toBe('idle');
    expect(state.currentItemId).toBeNull();
    expect(state.positionSec).toBe(0);
  });

  it('evento end marca ended e grava histórico', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    server.pushEvent({ event: 'end' });
    await vi.waitFor(() => {
      expect(h.engine.getState().status).toBe('ended');
    });
    expect(h.store.loadHistory()['item-1']).toBeDefined();
  });

  it('encerramento inesperado do processo vira estado error', async () => {
    const h = makeHarness();
    await playAndLoad(h);
    h.lastProcess().emitClose();
    await vi.waitFor(() => {
      expect(h.engine.getState().status).toBe('error');
    });
    expect(h.engine.getState().errorMessage).toBe('Processo mpv terminou inesperadamente');
  });

  it('dispose envia quit, mata o processo e destrói a viewport', async () => {
    const h = makeHarness();
    const server = await playAndLoad(h);
    const control = h.lastProcess();
    await h.engine.dispose();
    expect(server.commands).toContainEqual(['quit']);
    expect(control.killed).toBe(true);
    expect(h.viewport.destroyed).toBe(true);
  });
});

describe('MpvPlayerEngine — notificação de estado', () => {
  it('onChange entrega cópias defensivas do estado', async () => {
    const h = makeHarness();
    const received: PlayerState[] = [];
    const unsubscribe = h.engine.onChange((state) => received.push(state));
    await playAndLoad(h);
    expect(received.length).toBeGreaterThan(0);
    const last = received[received.length - 1]!;
    expect(last.status).toBe('playing');
    last.tracks.push({ id: 99, type: 'audio', selected: false });
    expect(h.engine.getState().tracks).toHaveLength(0);
    unsubscribe();
    const countAfter = received.length;
    h.lastServer().pushEvent({ event: 'property-change', name: 'volume', data: 10 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received.length).toBe(countAfter);
  });
});