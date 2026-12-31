import { createServer, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PlayerState, PlayerViewportBounds } from '@m3udeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INVALID_BINARY_MESSAGE,
  LIVE_STREAM_LAVF_O,
  MISSING_BINARY_MESSAGE,
  MpvPlayerEngine,
  sanitizeLogText,
  summarizeLogReason,
  VOD_STREAM_LAVF_O,
  type IPlayerEngine,
} from './player-engine.js';
import type { IpcClient, IpcEvent } from './mpv-ipc.js';
import { MpvIpcClient } from './mpv-ipc.js';
import type { SpawnFn, SpawnedProcess } from './spawn.js';
import { Store, type PlayerSettings } from '@m3udeck/core';

/**
 * Testes do motor mpv com um servidor fake em Named Pipe real: o harness
 * espelha o protocolo do mpv (reply por request_id, property-change,
 * file-loaded, end-file) sem depender de binário externo.
 */

let harnessSeq = 0;

class FakeMpvServer {
  readonly pipeName: string;
  readonly commands: unknown[][] = [];
  tracks: unknown[] = [];
  duration: number | null = null;
  seekable = true;
  readonly failCommands = new Set<string>();
  private server: ReturnType<typeof createServer>;
  private readonly sockets = new Set<Socket>();
  private started: Promise<void>;

  constructor(pipeName: string) {
    this.pipeName = pipeName;
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.setEncoding('utf8');
      let buffer = '';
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
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.started = new Promise((resolve) => {
      this.server.once('listening', resolve);
      this.server.listen(this.pipeName);
    });
  }

  private commandName(command: unknown[]): string {
    const first = command[0];
    if (typeof first === 'object' && first !== null) {
      return String((first as Record<string, unknown>)['name'] ?? '');
    }
    return String(first);
  }

  private handleLine(line: string, socket: Socket): void {
    const parsed = JSON.parse(line) as { command: unknown[]; request_id: number };
    this.commands.push(parsed.command);
    const name = this.commandName(parsed.command);
    // falha por nome ou por nome + contagem de argumentos (ex.: 'loadfile:5'
    // falha apenas a forma com options — B1 R1)
    if (this.failCommands.has(name) || this.failCommands.has(`${name}:${parsed.command.length}`)) {
      socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'Falha no comando' })}\n`);
      return;
    }
    if (name === 'get_property') {
      const property = String(parsed.command[1]);
      const data =
        property === 'track-list'
          ? this.tracks
          : property === 'duration'
            ? this.duration
            : property === 'seekable'
              ? this.seekable
              : null;
      socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'success', data })}\n`);
      return;
    }
    socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'success' })}\n`);
  }

  pushEvent(event: IpcEvent): void {
    const payload = `${JSON.stringify(event)}\n`;
    for (const socket of this.sockets) {
      socket.write(payload);
    }
  }

  async close(): Promise<void> {
    await this.started;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

interface FakeControl extends SpawnedProcess {
  killed: boolean;
  emitClose(code?: number | null): void;
  emitError(error: Error): void;
  emitStdout(chunk: string): void;
}

function makeFakeProcess(): FakeControl {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const control = {
    stdout,
    killed: false,
    kill() {
      control.killed = true;
      queueMicrotask(() => control.emitClose());
      return true;
    },
    on(event: 'error' | 'close', listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    emitClose(code: number | null = 0) {
      emitter.emit('close', code, null);
    },
    emitError(error: Error) {
      emitter.emit('error', error);
    },
    emitStdout(chunk: string) {
      stdout.emit('data', Buffer.from(chunk));
    },
  };
  return control as unknown as FakeControl;
}

interface HarnessOptions {
  withBinary?: boolean;
  resourcesDirs?: string[];
  connectPipe?: (pipeName: string) => IpcClient;
  /** Saída do probe `--version`; null simula binário inválido. */
  probeStdout?: string | null;
  /** Pre-seed do settings.json antes da construção do motor (nitpick 3). */
  settings?: PlayerSettings;
  /** Diretório de logs do app: ativa `--log-file` por processo (t_abf1f2be). */
  logDir?: string | null;
  /** Backoff de reconexão ao vivo em ms (índice = tentativa - 1). */
  reconnectBackoffMs?: readonly number[];
  /** Cache de shaders GPU: ativa `--gpu-shader-cache*` no spawn (Marco 5 C). */
  shaderCacheDir?: string | null;
  /** Throttle de emit das props de buffer em ms (Marco 5 B; padrão 300). */
  bufferThrottleMs?: number;
}

interface Harness {
  engine: IPlayerEngine;
  store: Store;
  viewport: {
    ensured: number;
    destroyed: boolean;
    bounds: PlayerViewportBounds | null;
    ensure(): number;
    setBounds(bounds: PlayerViewportBounds): void;
    getWindow(): null;
    destroy(): void;
  };
  playerProcesses: { args: string[]; control: FakeControl }[];
  probeProcesses: FakeControl[];
  servers: FakeMpvServer[];
  dir: string;
}

async function makeHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = mkdtempSync(path.join(tmpdir(), 'iptv-engine-test-'));
  const store = new Store(dir);
  if (options.settings !== undefined) store.saveSettings(options.settings);
  const viewport = {
    ensured: 0,
    destroyed: false,
    bounds: null as PlayerViewportBounds | null,
    ensure() {
      this.ensured += 1;
      return 4242;
    },
    setBounds(bounds: PlayerViewportBounds) {
      this.bounds = { ...bounds };
    },
    getWindow() {
      return null;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  const playerProcesses: { args: string[]; control: FakeControl }[] = [];
  const probeProcesses: FakeControl[] = [];
  const servers: FakeMpvServer[] = [];
  harnessSeq += 1;
  const pipeNamePrefix = `\\\\.\\pipe\\iptv-engine-test-${process.pid}-${harnessSeq}`;
  const probeStdout = options.probeStdout === undefined ? 'mpv 0.38.0\n' : options.probeStdout;
  const spawn = ((binaryPath: string, args: readonly string[], _opts: { shell?: boolean; windowsHide?: boolean; stdio?: string }) => {
    if (args.includes('--version')) {
      const control = makeFakeProcess();
      probeProcesses.push(control);
      queueMicrotask(() => {
        if (probeStdout !== null) control.emitStdout(probeStdout);
        control.emitClose();
      });
      return control;
    }
    const pipeName =
      args.find((arg) => arg.startsWith('--input-ipc-server='))?.slice('--input-ipc-server='.length) ?? '';
    const server = new FakeMpvServer(pipeName);
    servers.push(server);
    const control = makeFakeProcess();
    playerProcesses.push({ args: [...args], control });
    return control;
  }) as SpawnFn;
  const engine = new MpvPlayerEngine({
    store,
    resourcesDirs: options.resourcesDirs ?? [],
    viewport,
    env: { PATH: '' },
    spawn,
    pipeNamePrefix,
    ...(options.logDir !== undefined ? { logDir: options.logDir } : {}),
    ...(options.reconnectBackoffMs !== undefined
      ? { reconnectBackoffMs: options.reconnectBackoffMs }
      : {}),
    ...(options.shaderCacheDir !== undefined ? { shaderCacheDir: options.shaderCacheDir } : {}),
    ...(options.bufferThrottleMs !== undefined ? { bufferThrottleMs: options.bufferThrottleMs } : {}),
    ...(options.connectPipe !== undefined ? { connectPipe: options.connectPipe } : {}),
  });
  if (options.withBinary !== false) {
    const configured = path.join(dir, 'mpv.exe');
    writeFileSync(configured, 'fake');
    await engine.setBinaryPath(configured);
  }
  const harness: Harness = { engine, store, viewport, playerProcesses, probeProcesses, servers, dir };
  openHarnesses.push(harness);
  return harness;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timeout aguardando condição de teste');
}

function lastServer(harness: Harness): FakeMpvServer {
  const server = harness.servers[harness.servers.length - 1];
  if (server === undefined) throw new Error('nenhum servidor mpv foi spawado');
  return server;
}

async function playAndLoad(
  harness: Harness,
  overrides?: Partial<Parameters<IPlayerEngine['play']>[0]>,
): Promise<void> {
  await harness.engine.play({
    itemId: 'item-1',
    title: 'Canal A',
    streamUrl: 'https://stream.example/a.ts',
    headers: { userAgent: 'IPTV/1.0', referrer: 'https://ref.example' },
    startPositionSec: 30,
    ...overrides,
  });
  lastServer(harness).pushEvent({ event: 'file-loaded' });
  await waitFor(() => harness.engine.getState().status === 'playing');
}

// harnesses ficam vivos entre asserções; fecha todos no fim de cada teste
const openHarnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of openHarnesses.splice(0)) {
    for (const server of harness.servers) {
      await server.close();
    }
    harness.store.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

describe('MpvPlayerEngine', () => {
  it('estado inicial: missing_binary quando não há binário', async () => {
    const harness = await makeHarness({ withBinary: false });
    expect(harness.engine.getState().status).toBe('missing_binary');
    expect(harness.engine.getState().errorMessage).toBe(MISSING_BINARY_MESSAGE);
    expect(harness.engine.getDiagnostics()).toEqual({
      available: false,
      status: 'missing_binary',
      source: 'none',
      configuredPath: null,
      binaryPath: null,
      version: null,
      errorMessage: MISSING_BINARY_MESSAGE,
      logFile: null,
      logMessages: [],
    });
  });

  it('descobre binário configurado: status ready, source configured e configuredPath', async () => {
    const harness = await makeHarness();
    await waitFor(() => harness.engine.getDiagnostics().version === 'mpv 0.38.0');
    const diagnostics = harness.engine.getDiagnostics();
    expect(diagnostics.available).toBe(true);
    expect(diagnostics.status).toBe('ready');
    expect(diagnostics.source).toBe('configured');
    expect(diagnostics.binaryPath?.endsWith('mpv.exe')).toBe(true);
    expect(diagnostics.configuredPath?.endsWith('mpv.exe')).toBe(true);
    expect(harness.engine.getState().status).toBe('idle');
    expect(harness.probeProcesses).toHaveLength(1);
  });

  it('probe de versão falho marca invalid_binary', async () => {
    const harness = await makeHarness({ probeStdout: null });
    await waitFor(() => harness.engine.getDiagnostics().status === 'invalid_binary');
    const diagnostics = harness.engine.getDiagnostics();
    expect(diagnostics.status).toBe('invalid_binary');
    expect(diagnostics.errorMessage).toBe(INVALID_BINARY_MESSAGE);
    expect(diagnostics.version).toBeNull();
  });

  it('encontra mpv.exe em resources/bin/mpv (bundled) e reporta versão', async () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'iptv-engine-res-'));
    const binDir = path.join(resources, 'bin', 'mpv');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, 'mpv.exe'), 'fake');
    const harness = await makeHarness({ withBinary: false, resourcesDirs: [resources] });
    await waitFor(() => harness.engine.getDiagnostics().version === 'mpv 0.38.0');
    const diagnostics = harness.engine.getDiagnostics();
    expect(diagnostics.binaryPath).toBe(path.join(binDir, 'mpv.exe'));
    expect(diagnostics.source).toBe('bundled');
    expect(diagnostics.status).toBe('ready');
    expect(diagnostics.configuredPath).toBeNull();
    rmSync(resources, { recursive: true, force: true });
  });

  it('setBinaryPath(null) limpa override e re-descobre para bundled', async () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'iptv-engine-res-'));
    const binDir = path.join(resources, 'bin', 'mpv');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, 'mpv.exe'), 'fake');
    const harness = await makeHarness({ resourcesDirs: [resources] });
    await waitFor(() => harness.engine.getDiagnostics().source === 'configured');
    const diagnostics = await harness.engine.setBinaryPath(null);
    expect(diagnostics.configuredPath).toBeNull();
    expect(diagnostics.source).toBe('bundled');
    expect(diagnostics.binaryPath).toBe(path.join(binDir, 'mpv.exe'));
    expect(harness.store.loadSettings().mpvBinaryPath).toBeNull();
    rmSync(resources, { recursive: true, force: true });
  });

  it('setBinaryPath valida: exige absoluto .exe e rejeita UNC', async () => {
    const harness = await makeHarness();
    await expect(harness.engine.setBinaryPath('relativo/mpv.exe')).rejects.toThrow(/absoluto/);
    await expect(harness.engine.setBinaryPath('C:\\tools\\mpv')).rejects.toThrow(/\.exe/);
    await expect(harness.engine.setBinaryPath('\\\\srv\\share\\mpv.exe')).rejects.toThrow(/UNC/);
  });

  it('spawna mpv com shell:false, wid, pipe único, flags de endurecimento e loadfile em forma de array', async () => {
    const harness = await makeHarness();
    await harness.engine.play({
      itemId: 'item-1',
      title: 'Canal A',
      streamUrl: 'https://stream.example/a.ts',
      headers: { userAgent: 'IPTV/1.0', referrer: 'https://ref.example' },
      startPositionSec: 30,
    });
    expect(harness.playerProcesses).toHaveLength(1);
    const { args, control } = harness.playerProcesses[0]!;
    expect(control.killed).toBe(false);
    expect(args).toContain('--wid=4242');
    expect(args).toContain('--hwdec=auto-safe');
    expect(args).toContain('--osc=no');
    expect(args).toContain('--idle=yes');
    expect(args).toContain('--force-window=yes');
    // endurecimento (nitpick 5) e volume inicial coerente com o estado (nitpick 4):
    expect(args).toContain('--no-config');
    expect(args).toContain('--load-scripts=no');
    expect(args).toContain('--ytdl=no');
    expect(args).toContain('--input-default-bindings=no');
    expect(args).toContain('--input-vo-keyboard=no');
    expect(args).toContain('--terminal=no');
    expect(args).toContain('--volume=80');
    expect(args).toContain('--mute=no');
    // opções inválidas antigas removidas (B1):
    expect(args).not.toContain('--no-console');
    expect(args).not.toContain('--no-video-title-show');
    // headers viram flags dedicadas (nitpick 6):
    expect(args).toContain('--user-agent=IPTV/1.0');
    expect(args).toContain('--referrer=https://ref.example');
    expect(args.some((arg) => arg.startsWith('--http-header-fields'))).toBe(false);
    const pipeArg = args.find((arg) => arg.startsWith('--input-ipc-server='));
    expect(pipeArg?.startsWith('--input-ipc-server=\\\\.\\pipe\\iptv-engine-test-')).toBe(true);
    // pipeNamePrefix do harness garante unicidade por teste (.hermes.md §4):
    expect(pipeArg).toContain(String(process.pid));
    // loadfile na forma de array (o build mpv 0.42 dev rejeita {name:...});
    // startPositionSec vai nas options posicionais do loadfile (B1 R1: seek
    // antes do file-loaded era rejeitado em silêncio pelo mpv):
    expect(lastServer(harness).commands).toContainEqual([
      'loadfile',
      'https://stream.example/a.ts',
      'replace',
      '-1',
      'start=30',
    ]);
    expect(lastServer(harness).commands.some((command) => commandName(command) === 'seek')).toBe(false);
    expect(harness.viewport.ensured).toBe(1);
  });

  it('registra observe_property para todas as propriedades observadas (B2)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const observed = lastServer(harness)
      .commands.filter((command) => command[0] === 'observe_property')
      .map((command) => String(command[2]));
    expect(observed).toEqual([
      'time-pos',
      'duration',
      'pause',
      'volume',
      'mute',
      'idle-active',
      'paused-for-cache',
      'seekable',
      'cache-buffering-state',
      'demuxer-cache-duration',
      'track-list',
    ]);
  });

  it('play resolve em loading; file-loaded vira playing; pause propaga', async () => {
    const harness = await makeHarness();
    await harness.engine.play({
      itemId: 'item-1',
      title: 'Canal A',
      streamUrl: 'https://stream.example/a.ts',
    });
    expect(harness.engine.getState().status).toBe('loading');
    const server = lastServer(harness);
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    server.pushEvent({ event: 'property-change', name: 'time-pos', data: 12.7 });
    await waitFor(() => harness.engine.getState().positionSec === 12.7);
    server.pushEvent({ event: 'property-change', name: 'pause', data: true });
    await waitFor(() => harness.engine.getState().status === 'paused');
    await harness.engine.resume();
    expect(harness.engine.getState().status).toBe('playing');
  });

  it('end-file reason=eof marca ended e grava histórico', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.pushEvent({ event: 'property-change', name: 'time-pos', data: 42.9 });
    await waitFor(() => harness.engine.getState().positionSec === 42.9);
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'ended');
    expect(harness.store.loadHistory()['item-1']?.lastPositionSec).toBe(42);
  });

  it('end-file reason=error marca error com mensagem (B3)', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'item-1', title: 'X', streamUrl: 'https://a.b/404.ts' });
    lastServer(harness).pushEvent({ event: 'end-file', reason: 'error' });
    await waitFor(() => harness.engine.getState().status === 'error');
    expect(harness.engine.getState().errorMessage).toBe('Erro ao reproduzir a mídia');
  });

  it('resolve streamUrl/headers/category pelo itemId no catálogo (B8)', async () => {
    const harness = await makeHarness();
    harness.store.replaceItemsForSource('src-1', [
      {
        id: 'item-1',
        sourceId: 'src-1',
        title: 'Filme do catálogo',
        streamUrl: 'https://catalog.example/a.ts',
        category: 'movie',
        groupTitle: 'Filmes',
        isFavorite: false,
        headers: { userAgent: 'Catalog/1.0' },
      },
    ]);
    await harness.engine.play({
      itemId: 'item-1',
      title: 'Filme do catálogo',
      streamUrl: 'https://evil.example/b.ts',
      headers: { userAgent: 'Renderer/9.9' },
    });
    expect(lastServer(harness).commands).toContainEqual([
      'loadfile',
      'https://catalog.example/a.ts',
      'replace',
    ]);
    const { args } = harness.playerProcesses[0]!;
    expect(args).toContain('--user-agent=Catalog/1.0');
    expect(args).not.toContain('--user-agent=Renderer/9.9');
    // category do catálogo → não live → seekable true
    expect(harness.engine.getState().seekable).toBe(true);
  });

  it('seleção de faixas via aid/sid; null desliga com no (B6)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.tracks = [
      { id: 1, type: 'audio', title: 'Português', lang: 'por', selected: true, default: true },
      { id: 2, type: 'audio', title: 'Inglês', lang: 'eng' },
      { id: 3, type: 'sub', title: 'Legendas', lang: 'por', forced: true },
    ];
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().tracks.length === 3);
    const state = harness.engine.getState();
    expect(state.tracks[0]).toMatchObject({ selected: true, isDefault: true });
    expect(state.tracks[2]).toMatchObject({ forced: true });
    await harness.engine.selectTrack('audio', 2);
    expect(server.commands).toContainEqual(['set_property', 'aid', 2]);
    expect(harness.engine.getState().tracks.map((track) => track.selected)).toEqual([false, true, false]);
    await harness.engine.selectTrack('audio', null);
    expect(server.commands).toContainEqual(['set_property', 'aid', 'no']);
    expect(harness.engine.getState().tracks.map((track) => track.selected)).toEqual([false, false, false]);
  });

  it('volume clamp 0..100; mute', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    await harness.engine.setVolume(140);
    expect(server.commands).toContainEqual(['set_property', 'volume', 100]);
    expect(harness.engine.getState().volume).toBe(100);
    await harness.engine.setVolume(-5);
    expect(server.commands).toContainEqual(['set_property', 'volume', 0]);
    expect(harness.engine.getState().volume).toBe(0);
    await harness.engine.setMuted(true);
    expect(server.commands).toContainEqual(['set_property', 'mute', true]);
    expect(harness.engine.getState().muted).toBe(true);
  });

  it('seek absolute e relative; no-op quando !seekable', async () => {
    const harness = await makeHarness();
    // filme → seekable true
    await playAndLoad(harness, { category: 'movie' });
    const server = lastServer(harness);
    await harness.engine.seek(120);
    expect(server.commands).toContainEqual(['seek', 120, 'absolute']);
    expect(harness.engine.getState().positionSec).toBe(120);
    await harness.engine.seek(30, 'relative');
    expect(server.commands).toContainEqual(['seek', 30, 'relative']);
    expect(harness.engine.getState().positionSec).toBe(150);
    // live → seekable false → no-op seguro
    const live = await makeHarness();
    await live.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    lastServer(live).seekable = false;
    lastServer(live).pushEvent({ event: 'file-loaded' });
    await waitFor(() => live.engine.getState().status === 'playing');
    expect(live.engine.getState().seekable).toBe(false);
    const liveServer = lastServer(live);
    await live.engine.seek(60);
    expect(liveServer.commands.some((command) => commandName(command) === 'seek')).toBe(false);
    expect(live.engine.getState().positionSec).toBe(0);
  });

  it('connect que falha mata o filho e coloca estado em error (B4)', async () => {
    const failingClient: IpcClient = {
      connect: () => Promise.reject(new Error('ENOENT: pipe indisponível')),
      send: () => Promise.reject(new Error('Pipe não conectado')),
      onEvent: () => undefined,
      close: () => undefined,
      connected: false,
    };
    const harness = await makeHarness({ connectPipe: () => failingClient });
    await expect(
      harness.engine.play({ itemId: 'item-1', title: 'X', streamUrl: 'https://a.b/a.ts' }),
    ).rejects.toThrow(/ENOENT/);
    expect(harness.engine.getState().status).toBe('error');
    expect(harness.engine.getState().errorMessage).toContain('Falha ao conectar ao pipe do mpv');
    expect(harness.playerProcesses).toHaveLength(1);
    expect(harness.playerProcesses[0]!.control.killed).toBe(true);
  });

  it('play concorrente com os mesmos headers spawna um único processo (B5)', async () => {
    const harness = await makeHarness();
    await Promise.all([
      harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' }),
      harness.engine.play({ itemId: 'b', title: 'B', streamUrl: 'https://a.b/b.ts' }),
    ]);
    expect(harness.playerProcesses).toHaveLength(1);
  });

  it('close atrasado do processo antigo não derruba o processo novo (B5)', async () => {
    const harness = await makeHarness();
    await harness.engine.play({
      itemId: 'a',
      title: 'A',
      streamUrl: 'https://a.b/a.ts',
      headers: { userAgent: 'A' },
    });
    const first = harness.playerProcesses[0]!;
    await harness.engine.play({
      itemId: 'b',
      title: 'B',
      streamUrl: 'https://a.b/b.ts',
      headers: { userAgent: 'B' },
    });
    const second = harness.playerProcesses[1]!;
    expect(harness.playerProcesses).toHaveLength(2);
    // close atrasado do mpv antigo chega depois de o novo estar registrado:
    first.control.emitClose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.engine.getState().status).toBe('loading');
    expect(harness.engine.getState().errorMessage).toBeNull();
    // o novo processo segue vivo e carrega:
    lastServer(harness).pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    expect(second.control.killed).toBe(false);
  });

  it('reply de erro do mpv rejeita o play', async () => {
    // atrasa o connect para dar tempo de marcar loadfile como falho antes do envio
    const harness = await makeHarness({
      connectPipe: (pipeName) => {
        const client = new MpvIpcClient(pipeName);
        const originalConnect = client.connect.bind(client);
        client.connect = () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              void originalConnect().then(resolve);
            }, 30);
          });
        return client;
      },
    });
    const playPromise = harness.engine
      .play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' })
      .catch((error: unknown) => error);
    await waitFor(() => harness.servers.length === 1);
    lastServer(harness).failCommands.add('loadfile');
    const error = await playPromise;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Falha no comando/);
    // R2-B3: o estado não fica preso em loading — falha assíncrona vira error
    expect(harness.engine.getState().status).toBe('error');
    expect(harness.engine.getState().errorMessage).toContain('Erro ao reproduzir a mídia');
  });

  it('loadfile com options rejeitado cai para loadfile simples + seek diferido no file-loaded (B1 R1 fallback)', async () => {
    // atrasa o connect para dar tempo de marcar a forma com options como falha
    const harness = await makeHarness({
      connectPipe: (pipeName) => {
        const client = new MpvIpcClient(pipeName);
        const originalConnect = client.connect.bind(client);
        client.connect = () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              void originalConnect().then(resolve);
            }, 30);
          });
        return client;
      },
    });
    const playPromise = harness.engine
      .play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts', startPositionSec: 30 })
      .catch((error: unknown) => error);
    await waitFor(() => harness.servers.length === 1);
    // só a forma de 5 elementos (com options) falha; a simples passa
    lastServer(harness).failCommands.add('loadfile:5');
    const error = await playPromise;
    expect(error).toBeUndefined();
    const server = lastServer(harness);
    expect(server.commands).toContainEqual(['loadfile', 'https://a.b/a.ts', 'replace']);
    // o seek ainda não foi enviado: só depois do file-loaded
    expect(server.commands.some((command) => commandName(command) === 'seek')).toBe(false);
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => server.commands.some((command) => commandName(command) === 'seek'));
    expect(server.commands).toContainEqual(['seek', 30, 'absolute']);
  });

  it('dispose durante spawn não deixa processo órfão', async () => {
    // client cujo connect só resolve após 30ms: o dispose chega durante o spawn
    const slowClient = (): IpcClient => ({
      connect: () =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, 30);
        }),
      send: () => Promise.resolve({ error: 'success' }),
      onEvent: () => undefined,
      close: () => undefined,
      connected: true,
    });
    const harness = await makeHarness({ connectPipe: slowClient });
    const playPromise = harness.engine
      .play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' })
      .catch((error: unknown) => error);
    const disposePromise = harness.engine.dispose();
    await playPromise;
    await disposePromise;
    expect(harness.playerProcesses).toHaveLength(1);
    expect(harness.playerProcesses[0]!.control.killed).toBe(true);
    expect(harness.engine.getState().status).toBe('idle');
  });

  it('stop volta a idle zerando item, posição, duração, trilhas e erro (B9)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.tracks = [{ id: 1, type: 'audio', selected: true }];
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().tracks.length === 1);
    server.pushEvent({ event: 'property-change', name: 'duration', data: 300 });
    await waitFor(() => harness.engine.getState().durationSec === 300);
    await harness.engine.stop();
    const state = harness.engine.getState();
    expect(state.status).toBe('idle');
    expect(state.currentItemId).toBeNull();
    expect(state.currentTitle).toBeNull();
    expect(state.positionSec).toBe(0);
    expect(state.durationSec).toBeNull();
    expect(state.tracks).toEqual([]);
    expect(state.errorMessage).toBeNull();
    expect(server.commands).toContainEqual(['stop']);
  });

  it('troca de item sem stop grava o histórico do item anterior (nitpick 3)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness, { itemId: 'item-1' });
    const server = lastServer(harness);
    server.pushEvent({ event: 'property-change', name: 'time-pos', data: 55.5 });
    await waitFor(() => harness.engine.getState().positionSec === 55.5);
    await harness.engine.play({ itemId: 'item-2', title: 'B', streamUrl: 'https://a.b/b.ts' });
    expect(harness.store.loadHistory()['item-1']?.lastPositionSec).toBe(55);
    expect(harness.engine.getState().currentItemId).toBe('item-2');
  });

  it('setVolume/setMuted sem processo atualizam o estado e sobrevivem ao respawn (R2-B6)', async () => {
    const harness = await makeHarness();
    // sem processo: o valor pedido é guardado no estado (não descartado)
    await harness.engine.setVolume(50);
    await harness.engine.setMuted(true);
    expect(harness.engine.getState().volume).toBe(50);
    expect(harness.engine.getState().muted).toBe(true);
    // o spawn casa o estado: volume/mute do usuário vão na linha de comando
    await playAndLoad(harness);
    const { args } = harness.playerProcesses[0]!;
    expect(args).toContain('--volume=50');
    expect(args).toContain('--mute=yes');
    // respawn por troca de headers também preserva o volume do usuário
    await harness.engine.play({
      itemId: 'item-1',
      title: 'Canal A',
      streamUrl: 'https://stream.example/a.ts',
      headers: { userAgent: 'IPTV/2.0' },
    });
    await waitFor(() => harness.playerProcesses.length === 2);
    expect(harness.playerProcesses[1]!.args).toContain('--volume=50');
    expect(harness.playerProcesses[1]!.args).toContain('--mute=yes');
  });

  it('setViewport valida e repassa bounds; aceita em idle/missing_binary', async () => {
    const harness = await makeHarness();
    await harness.engine.setViewport({ x: 10, y: 20, width: 640, height: 360, visible: true });
    expect(harness.viewport.bounds).toEqual({ x: 10, y: 20, width: 640, height: 360, visible: true });
    await expect(
      harness.engine.setViewport({ x: Number.NaN, y: 0, width: 10, height: 10, visible: true }),
    ).rejects.toThrow(/Viewport inválido/);
    await expect(
      harness.engine.setViewport({ x: 0, y: 0, width: -5, height: 10, visible: true }),
    ).rejects.toThrow(/Viewport inválido/);
    // coords negativas também são rejeitadas (contrato ipc.ts: nitpick 15)
    await expect(
      harness.engine.setViewport({ x: -10, y: 0, width: 10, height: 10, visible: true }),
    ).rejects.toThrow(/Viewport inválido/);
    await expect(
      harness.engine.setViewport({ x: 0, y: -5, width: 10, height: 10, visible: true }),
    ).rejects.toThrow(/Viewport inválido/);
  });

  it('revision é monotônico por emissão e getState não sobrescreve evento mais novo (B9)', async () => {
    const harness = await makeHarness();
    const seen: number[] = [];
    harness.engine.onChange((state) => seen.push(state.revision ?? 0));
    await playAndLoad(harness);
    lastServer(harness).pushEvent({ event: 'property-change', name: 'volume', data: 42 });
    await waitFor(() => harness.engine.getState().volume === 42);
    expect(seen.length).toBeGreaterThan(1);
    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]!).toBeGreaterThan(seen[index - 1]!);
    }
    // getState devolve revision >= do último evento entregue
    expect(harness.engine.getState().revision).toBeGreaterThanOrEqual(seen[seen.length - 1]!);
  });

  it('dispose envia quit, mata o processo e destrói a viewport', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const { control } = harness.playerProcesses[0]!;
    const server = lastServer(harness);
    await harness.engine.dispose();
    expect(server.commands).toContainEqual(['quit']);
    expect(control.killed).toBe(true);
    expect(harness.viewport.destroyed).toBe(true);
    expect(harness.engine.getState().status).toBe('idle');
  });

  it('onChange entrega cópias defensivas do estado', async () => {
    const harness = await makeHarness();
    let last: PlayerState | null = null;
    const unsubscribe = harness.engine.onChange((state) => {
      last = state;
    });
    await playAndLoad(harness);
    expect(last).not.toBeNull();
    last!.tracks.push({ id: 99, type: 'audio', selected: false });
    expect(harness.engine.getState().tracks).toHaveLength(0);
    unsubscribe();
    lastServer(harness).pushEvent({ event: 'property-change', name: 'volume', data: 11 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(last!.volume).not.toBe(11);
  });

  // ------------------------------------------------------------ rodada 3

  it('end-file stop e idle-active durante loading não derrubam o estado (R2-B2)', async () => {
    const harness = await makeHarness();
    // troca de canal: loadfile … replace emite end-file reason=stop sobre o
    // arquivo anterior enquanto o estado ainda está em loading
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    expect(harness.engine.getState().status).toBe('loading');
    const server = lastServer(harness);
    server.pushEvent({ event: 'end-file', reason: 'stop' });
    server.pushEvent({ event: 'property-change', name: 'idle-active', data: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.engine.getState().status).toBe('loading');
    expect(harness.engine.getState().currentItemId).toBe('a');
    // o arquivo novo carrega e o estado segue para playing
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
  });

  it('seek relativo aceita negativo e seek após stop é no-op (R2-B4)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness, { category: 'movie' });
    const server = lastServer(harness);
    // relativo pode voltar no tempo (clampado em 0)
    await harness.engine.seek(-30, 'relative');
    expect(server.commands).toContainEqual(['seek', -30, 'relative']);
    expect(harness.engine.getState().positionSec).toBe(0);
    await harness.engine.seek(30, 'relative');
    expect(harness.engine.getState().positionSec).toBe(30);
    // absoluto negativo continua inválido
    await expect(harness.engine.seek(-5)).rejects.toThrow(/inválida/);
    // após stop: seekable undefined → no-op mesmo com processo vivo
    await harness.engine.stop();
    const before = server.commands.length;
    await harness.engine.seek(10);
    expect(server.commands.length).toBe(before);
    expect(harness.engine.getState().positionSec).toBe(0);
  });

  it('mpvBinaryPath inválido no settings.json é ignorado (nitpick 3)', async () => {
    const harness = await makeHarness({
      withBinary: false,
      settings: { mpvBinaryPath: 'relativo/mpv.exe' },
    });
    // caminho relativo não vira spawn: motor fica missing_binary
    expect(harness.engine.getDiagnostics().status).toBe('missing_binary');
    expect(harness.engine.getDiagnostics().configuredPath).toBeNull();
  });

  it('versão é descartada quando o binário muda e invalid_binary não é available (nitpick 4)', async () => {
    const harness = await makeHarness();
    await waitFor(() => harness.engine.getDiagnostics().version === 'mpv 0.38.0');
    const outro = path.join(harness.dir, 'outro.exe');
    writeFileSync(outro, 'fake');
    const diagnostics = await harness.engine.setBinaryPath(outro);
    // versão obsoleta descartada imediatamente; probe assíncrono repreenche
    expect(diagnostics.version).toBeNull();
    await waitFor(() => harness.engine.getDiagnostics().version === 'mpv 0.38.0');
    // binário inválido: arquivo existe mas não é confiável para spawn
    const invalido = await makeHarness({ probeStdout: null });
    await waitFor(() => invalido.engine.getDiagnostics().status === 'invalid_binary');
    expect(invalido.engine.getDiagnostics().available).toBe(false);
  });

  it('configurado inexistente é reportado nos diagnósticos (nitpick 2)', async () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'iptv-engine-res-'));
    const binDir = path.join(resources, 'bin', 'mpv');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(binDir, 'mpv.exe'), 'fake');
    const harness = await makeHarness({ withBinary: false, resourcesDirs: [resources] });
    const sumiu = path.join(harness.dir, 'sumiu.exe');
    const diagnostics = await harness.engine.setBinaryPath(sumiu);
    expect(diagnostics.source).toBe('bundled');
    expect(diagnostics.configuredPath).toBe(sumiu);
    expect(diagnostics.errorMessage).toContain('Caminho configurado não encontrado');
    rmSync(resources, { recursive: true, force: true });
  });

  it('loading é emitido antes do connect completar (nitpick 7)', async () => {
    const harness = await makeHarness({
      connectPipe: (pipeName) => {
        const client = new MpvIpcClient(pipeName);
        const originalConnect = client.connect.bind(client);
        client.connect = () =>
          new Promise<void>((resolve) => {
            setTimeout(() => void originalConnect().then(resolve), 40);
          });
        return client;
      },
    });
    const playPromise = harness.engine.play({
      itemId: 'a',
      title: 'A',
      streamUrl: 'https://a.b/a.ts',
    });
    // feedback imediato para a UI mesmo com connect lento
    expect(harness.engine.getState().status).toBe('loading');
    expect(harness.engine.getState().currentItemId).toBe('a');
    await playPromise;
  });

  it('startPositionSec inválida é rejeitada (nitpick 8)', async () => {
    const harness = await makeHarness();
    await expect(
      harness.engine.play({
        itemId: 'a',
        title: 'A',
        streamUrl: 'https://a.b/a.ts',
        startPositionSec: Number.NaN,
      }),
    ).rejects.toThrow(/startPositionSec inválida/);
    await expect(
      harness.engine.play({
        itemId: 'a',
        title: 'A',
        streamUrl: 'https://a.b/a.ts',
        startPositionSec: -5,
      }),
    ).rejects.toThrow(/startPositionSec inválida/);
  });

  it('pause funciona durante loading (nitpick 9)', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    expect(harness.engine.getState().status).toBe('loading');
    await harness.engine.pause();
    expect(harness.engine.getState().status).toBe('paused');
  });

  it('stop reseta o estado mesmo quando o send falha (nitpick 11)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    lastServer(harness).failCommands.add('stop');
    await harness.engine.stop();
    const state = harness.engine.getState();
    expect(state.status).toBe('idle');
    expect(state.currentItemId).toBeNull();
    expect(state.errorMessage).toBeNull();
  });

  it('onProcessError mata o filho e zera mediaLoaded (nitpick 12)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const { control } = harness.playerProcesses[0]!;
    control.emitError(new Error('boom'));
    await waitFor(() => harness.engine.getState().status === 'error');
    expect(control.killed).toBe(true);
    expect(harness.engine.getState().errorMessage).toContain('boom');
  });

  it('track-list observado atualiza as trilhas após o file-loaded (nitpick 10)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.tracks = [{ id: 1, type: 'audio', title: 'Áudio', selected: true }];
    server.pushEvent({
      event: 'property-change',
      name: 'track-list',
      data: [{ id: 1, type: 'audio', title: 'Áudio', selected: true }],
    });
    await waitFor(() => harness.engine.getState().tracks.length === 1);
    expect(harness.engine.getState().tracks[0]!.title).toBe('Áudio');
  });

  it('setBinaryPath durante reprodução reseta o estado de mídia (nitpick 5)', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    expect(harness.engine.getState().status).toBe('playing');
    const outro = path.join(harness.dir, 'outro.exe');
    writeFileSync(outro, 'fake');
    await harness.engine.setBinaryPath(outro);
    const state = harness.engine.getState();
    expect(state.status).toBe('idle');
    expect(state.currentItemId).toBeNull();
    expect(state.tracks).toEqual([]);
  });

  // ------------------------------------------------------------ rodada 4

  it('idle-active pós end-file não sobrescreve ended nem error (NB-2)', async () => {
    // com --idle=yes o mpv real emite idle-active=true logo após todo end-file;
    // o estado final do arquivo não pode cair para idle depois disso.
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'ended');
    server.pushEvent({ event: 'property-change', name: 'idle-active', data: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.engine.getState().status).toBe('ended');
    // erro de stream (o caso mais comum em IPTV) também sobrevive:
    const outro = await makeHarness();
    await outro.engine.play({ itemId: 'x', title: 'X', streamUrl: 'https://a.b/404.ts' });
    lastServer(outro).pushEvent({ event: 'end-file', reason: 'error' });
    await waitFor(() => outro.engine.getState().status === 'error');
    lastServer(outro).pushEvent({ event: 'property-change', name: 'idle-active', data: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outro.engine.getState().status).toBe('error');
    expect(outro.engine.getState().errorMessage).toBe('Erro ao reproduzir a mídia');
  });

  // ------------------------------------------------------------ rodada 5 (t_abf1f2be)

  it('args resilientes validados no 0.42 e UA padrão quando o item não traz EXTVLCOPT', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'a', title: 'Canal A', streamUrl: 'https://a.b/a.ts' });
    const { args } = harness.playerProcesses[0]!;
    expect(args).toContain('--demuxer-lavf-probesize=50000000');
    expect(args).toContain('--network-timeout=10');
    expect(args).toContain('--cache=yes');
    // Marco 5 (A): cache/pré-buffer — 150 MiB à frente, 32 MiB atrás, pausa
    // quando vazio (inclusive no início) e readahead de 60 s
    expect(args).toContain('--demuxer-max-bytes=150MiB');
    expect(args).not.toContain('--demuxer-max-bytes=67108864');
    expect(args).toContain('--cache-pause=yes');
    expect(args).toContain('--cache-pause-initial=yes');
    expect(args).toContain('--cache-pause-wait=3');
    expect(args).toContain('--demuxer-max-back-bytes=32MiB');
    expect(args).toContain('--demuxer-readahead-secs=60');
    expect(args).toContain(`--stream-lavf-o=${VOD_STREAM_LAVF_O}`);
    // sem headers no item: UA padrão do libavformat (alguns CDNs rejeitam sem UA)
    expect(args).toContain('--user-agent=Lavf/60.16.100');
    // com headers do item: o UA do item vence, sem duplicar a flag
    const outro = await makeHarness();
    await outro.engine.play({
      itemId: 'b',
      title: 'B',
      streamUrl: 'https://a.b/b.ts',
      headers: { userAgent: 'IPTV/1.0' },
    });
    const argsB = outro.playerProcesses[0]!.args;
    expect(argsB).toContain('--user-agent=IPTV/1.0');
    expect(argsB.filter((arg) => arg.startsWith('--user-agent='))).toHaveLength(1);
  });

  it('hwdec: auto-safe para todas as mídias — override H265 removido (Marco 5 C)', async () => {
    const harness = await makeHarness();
    // título H265 já NÃO vai mais para software decode: o override por regex
    // foi removido e o auto-safe do d3d11 cobre H.265 nos drivers atuais
    await harness.engine.play({
      itemId: 'h265',
      title: 'PLAYBOY FHD [H265]',
      streamUrl: 'https://a.b/h265.ts',
    });
    const args = harness.playerProcesses[0]!.args;
    expect(args).toContain('--hwdec=auto-safe');
    expect(args).not.toContain('--hwdec=no');
    expect(args.filter((arg) => arg.startsWith('--hwdec='))).toHaveLength(1);
    // demais canais também: auto-safe único, sem duplicação
    const outro = await makeHarness();
    await outro.engine.play({ itemId: 'h264', title: 'Canal HD', streamUrl: 'https://a.b/a.ts' });
    expect(outro.playerProcesses[0]!.args).toContain('--hwdec=auto-safe');
    expect(outro.playerProcesses[0]!.args).not.toContain('--hwdec=no');
  });

  it('shader cache: --gpu-shader-cache* só com shaderCacheDir configurado (Marco 5 C)', async () => {
    const shaderDir = mkdtempSync(path.join(tmpdir(), 'iptv-engine-shader-'));
    const harness = await makeHarness({ shaderCacheDir: shaderDir });
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    const args = harness.playerProcesses[0]!.args;
    expect(args).toContain('--gpu-shader-cache=yes');
    expect(args).toContain(`--gpu-shader-cache-dir=${shaderDir}`);
    // sem a dep: nenhuma flag de shader cache (testes isolados não poluem dir)
    const sem = await makeHarness();
    await sem.engine.play({ itemId: 'b', title: 'B', streamUrl: 'https://a.b/b.ts' });
    expect(sem.playerProcesses[0]!.args.some((arg) => arg.startsWith('--gpu-shader-cache'))).toBe(
      false,
    );
    rmSync(shaderDir, { recursive: true, force: true });
  });

  it('observabilidade: --log-file por processo, ring buffer de log-message sanitizado', async () => {
    const logDir = mkdtempSync(path.join(tmpdir(), 'iptv-engine-logs-'));
    const harness = await makeHarness({ logDir });
    await playAndLoad(harness);
    const { args } = harness.playerProcesses[0]!;
    const logArg = args.find((arg) => arg.startsWith('--log-file='));
    expect(logArg).toBeDefined();
    expect(logArg!.slice('--log-file='.length)).toBe(
      path.join(logDir, `mpv-${process.pid}-1.log`),
    );
    expect(args).toContain('--msg-level=all=v');
    // request_log_messages é assinado após o connect (aridade real validada
    // no mpv 0.42 bundled: um argumento — probe t_62906c2a)
    expect(lastServer(harness).commands).toContainEqual(['request_log_messages', 'info']);
    // log-message entra no ring buffer com URL/credencial mascaradas
    lastServer(harness).pushEvent({
      event: 'log-message',
      level: 'error',
      prefix: 'curl',
      text: '[curl] Could not resolve hostname celoricdn.online:80 http://user:pass@host/x.ts',
    });
    await waitFor(() => (harness.engine.getDiagnostics().logMessages ?? []).length === 1);
    const messages = harness.engine.getDiagnostics().logMessages!;
    expect(messages[0]).toContain('[error] curl');
    expect(messages[0]).toContain('Could not resolve hostname');
    expect(messages[0]).not.toContain('http://');
    expect(messages[0]).not.toContain('user:pass');
    expect(harness.engine.getDiagnostics().logFile).toBe(
      path.join(logDir, `mpv-${process.pid}-1.log`),
    );
    rmSync(logDir, { recursive: true, force: true });
  });

  it('ao vivo: eof transitório reconecta com backoff e file-loaded limpa a tentativa', async () => {
    const harness = await makeHarness({ reconnectBackoffMs: [5, 10, 15] });
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    const server = lastServer(harness);
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    // queda: eof do servidor → buffering + indicador de reconexão na UI
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'buffering');
    expect(harness.engine.getState().reconnectAttempt).toBe(1);
    // após o backoff, loadfile replace é reenviado no mesmo processo
    await waitFor(() =>
      server.commands.filter((command) => commandName(command) === 'loadfile').length === 2,
    );
    // stream voltou: tentativa limpa e estado playing
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    expect(harness.engine.getState().reconnectAttempt).toBeNull();
  });

  it('ao vivo: três quedas esgotam a reconexão e motivam o erro pelo ring buffer', async () => {
    const harness = await makeHarness({ reconnectBackoffMs: [5, 10, 15] });
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    const server = lastServer(harness);
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    // motivo derivado do log do mpv (DNS morto, como no probe p1)
    server.pushEvent({
      event: 'log-message',
      level: 'error',
      prefix: 'curl',
      text: '[curl] Could not resolve hostname celoricdn.online',
    });
    // loadfile passa a falhar: cada tentativa de reconexão esgota e reagenda
    server.failCommands.add('loadfile');
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'error', 3000);
    expect(harness.engine.getState().errorMessage).toBe(
      'Canal offline: o hostname do servidor não resolve',
    );
    expect(harness.engine.getState().reconnectAttempt).toBeNull();
    // três tentativas de reconexão além da primeira: loadfile inicial + 3
    expect(server.commands.filter((command) => commandName(command) === 'loadfile')).toHaveLength(4);
  });

  it('ao vivo: morte do processo também reconecta em vez de erro genérico', async () => {
    const harness = await makeHarness({ reconnectBackoffMs: [5, 10, 15] });
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    lastServer(harness).pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    harness.playerProcesses[0]!.control.emitClose(1);
    await waitFor(() => harness.engine.getState().status === 'buffering');
    expect(harness.engine.getState().reconnectAttempt).toBe(1);
    // respawna e recarrega o mesmo stream; o client do processo novo conecta
    // de forma assíncrona — espera o socket antes de emitir file-loaded
    await waitFor(() => harness.playerProcesses.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    lastServer(harness).pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    expect(harness.engine.getState().reconnectAttempt).toBeNull();
  });

  it('ao vivo: respawn após morte do processo reaplica stream-lavf-o de live antes do loadfile', async () => {
    // follow-up t_5a821011 (bug 4): o processo novo nasce só com a linha de
    // base estática do spawn — attemptReconnect deve reaplicar o
    // set_property stream-lavf-o por categoria antes do loadfile, senão o
    // reconnect_at_eof/reconnect_on_network_error se perde no respawn.
    const harness = await makeHarness({ reconnectBackoffMs: [5, 10, 15] });
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    lastServer(harness).pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    harness.playerProcesses[0]!.control.emitClose(1);
    await waitFor(() => harness.playerProcesses.length === 2);
    // no servidor do processo novo: set_property stream-lavf-o ANTES do
    // loadfile, com LIVE_STREAM_LAVF_O (reconnect_at_eof=1 presente)
    await waitFor(() => {
      const commands = lastServer(harness).commands;
      const setIndex = commands.findIndex(
        (command) => command[0] === 'set_property' && command[1] === 'stream-lavf-o',
      );
      const loadIndex = commands.findIndex((command) => command[0] === 'loadfile');
      return setIndex !== -1 && loadIndex !== -1 && setIndex < loadIndex;
    });
    expect(lastServer(harness).commands).toContainEqual([
      'set_property',
      'stream-lavf-o',
      LIVE_STREAM_LAVF_O,
    ]);
  });

  it('guarda defensiva: startPositionSec é ignorada em itens ao vivo', async () => {
    const harness = await makeHarness();
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
      startPositionSec: 30,
    });
    // loadfile sem options posicionais: nenhum start= para canal ao vivo
    expect(lastServer(harness).commands).toContainEqual(['loadfile', 'https://a.b/l.ts', 'replace']);
    // posição ao vivo não polui o histórico: troca de item não grava nada
    await harness.engine.play({ itemId: 'movie-1', title: 'Filme', streamUrl: 'https://a.b/m.ts' });
    expect(harness.store.loadHistory()['live-1']).toBeUndefined();
  });

  // ------------------------------------------------------------------
  // Hotfix v0.3.1 — bug 4: streams .ts ao vivo (libcurl x lavf)
  // ------------------------------------------------------------------

  it('bug 4: spawn desliga libcurl e cada loadfile recebe stream-lavf-o por categoria', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    const { args } = harness.playerProcesses[0]!;
    // libcurl desligado: o HTTP vai pelo FFmpeg/lavf, que honra reconnect
    expect(args).toContain('--curl-enabled=no');
    // VOD: reconexão lavf SEM reconnect_at_eof (eof é fim real da mídia)
    expect(lastServer(harness).commands).toContainEqual([
      'set_property',
      'stream-lavf-o',
      VOD_STREAM_LAVF_O,
    ]);
    expect(VOD_STREAM_LAVF_O).not.toContain('reconnect_at_eof');

    const live = await makeHarness();
    await live.engine.play({
      itemId: 'l',
      title: 'L',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    // live: reconnect_at_eof=1 presente (o servidor encerra o .ts em ~45 s)
    expect(lastServer(live).commands).toContainEqual([
      'set_property',
      'stream-lavf-o',
      LIVE_STREAM_LAVF_O,
    ]);
    expect(LIVE_STREAM_LAVF_O).toContain('reconnect_at_eof=1');
    // reconnect_at_eof pertence SÓ ao live: nenhum loadfile de VOD o recebe
    expect(
      lastServer(harness)
        .commands.filter(
          (command) => command[0] === 'set_property' && command[1] === 'stream-lavf-o',
        )
        .every((command) => !String(command[2]).includes('reconnect_at_eof')),
    ).toBe(true);
  });

  it('bug 4: ao vivo ignora duration do demuxer — durationSec fica null', async () => {
    const harness = await makeHarness();
    await harness.engine.play({
      itemId: 'l',
      title: 'L',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    const server = lastServer(harness);
    server.duration = 70; // duração falsa do cache do .ts (1:10 no buffer)
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    server.pushEvent({ event: 'property-change', name: 'duration', data: 70 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(harness.engine.getState().durationSec).toBeNull();

    // controle: em VOD a mesma duração do demuxer é aceita
    await harness.engine.play({ itemId: 'm', title: 'M', streamUrl: 'https://a.b/m.ts' });
    const movieServer = lastServer(harness);
    movieServer.duration = 300;
    movieServer.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().durationSec === 300);
  });

  // ------------------------------------------------------------ rodada 6 (t_62906c2a)

  it('erro de reprodução: errorDetails da tentativa + motivo legível sanitizado', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'movie-1', title: 'Filme', streamUrl: 'https://a.b/m.ts' });
    const server = lastServer(harness);
    server.pushEvent({ event: 'log-message', level: 'warn', prefix: 'ffmpeg', text: 'Too small packet size' });
    server.pushEvent({ event: 'log-message', level: 'info', prefix: 'vd', text: 'linha info não entra no diagnóstico' });
    server.pushEvent({
      event: 'log-message',
      level: 'error',
      prefix: 'ffmpeg',
      text: 'http://***.com/segredo/x.mp4: Server returned 404 Not Found',
    });
    server.pushEvent({ event: 'end-file', reason: 'error', file_error: 'Connection failed' });
    await waitFor(() => harness.engine.getState().status === 'error');
    const state = harness.engine.getState();
    // motivo legível da linha mais recente (404), sem URL nem credencial
    expect(state.errorMessage).toBe('Canal não encontrado no servidor (404)');
    // file_error do mpv primeiro, depois os [error]/[warn] da tentativa
    expect(state.errorDetails?.[0]).toBe('Connection failed');
    expect(state.errorDetails).toContain('[error] ffmpeg [url] Server returned 404 Not Found');
    expect(state.errorDetails).toContain('[warn] ffmpeg Too small packet size');
    // nível info não entra no diagnóstico de erro
    expect(state.errorDetails?.some((line) => line.includes('linha info'))).toBe(false);
    const joined = state.errorDetails!.join('\n');
    expect(joined).not.toContain('http://');
    expect(joined).not.toContain('cred');
  });

  it('erro do item anterior não contamina o diagnóstico do atual', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    const first = lastServer(harness);
    first.pushEvent({
      event: 'log-message',
      level: 'error',
      prefix: 'ffmpeg',
      text: 'Cannot open http://a.b/a.ts: 404',
    });
    first.pushEvent({ event: 'end-file', reason: 'error', file_error: 'Connection failed' });
    await waitFor(() => harness.engine.getState().status === 'error');
    expect(harness.engine.getState().errorDetails?.length).toBeGreaterThan(0);
    // novo item: diagnóstico limpo — o erro anterior não aparece
    await harness.engine.play({
      itemId: 'b',
      title: 'B',
      streamUrl: 'https://a.b/b.ts',
      headers: { userAgent: 'B/1.0' },
    });
    expect(harness.engine.getState().errorDetails).toBeUndefined();
    expect(harness.engine.getState().errorMessage).toBeNull();
    const second = lastServer(harness);
    second.pushEvent({
      event: 'log-message',
      level: 'error',
      prefix: 'stream',
      text: 'Connection timed out after 10s',
    });
    second.pushEvent({ event: 'end-file', reason: 'error', file_error: 'Timeout' });
    await waitFor(() => harness.engine.getState().status === 'error');
    const state = harness.engine.getState();
    expect(state.errorMessage).toBe('Timeout de rede ao conectar no canal');
    expect(state.errorDetails?.every((line) => !line.includes('/a.ts'))).toBe(true);
    expect(state.errorDetails).toContain('[error] stream Connection timed out after 10s');
  });

  it('summarizeLogReason: HTTP 410/429/458/5xx, reset, TLS, codec e .aria2', () => {
    const reason = (text: string): string | null => summarizeLogReason([`[error] ffmpeg ${text}`]);
    expect(reason('Server returned 410 Gone')).toBe('Canal removido do servidor (410)');
    expect(reason('Server returned 429 Too Many Requests')).toBe(
      'Muitas requisições ao servidor do canal (429)',
    );
    expect(reason('Server returned 458')).toBe('Servidor do canal limitou a conexão (458)');
    expect(reason('Server returned 503 Service Unavailable')).toBe('Erro no servidor do canal (5xx)');
    expect(reason('Server returned 500 Internal Server Error')).toBe('Erro no servidor do canal (5xx)');
    expect(reason('Connection reset by peer')).toBe('Conexão reiniciada pelo servidor do canal');
    expect(reason('SSL certificate problem')).toBe('Falha TLS/SSL na conexão com o canal');
    expect(reason('Unsupported codec hevc')).toBe('Codec ou formato não suportado');
    expect(reason('movie.mkv.aria2')).toBe(
      'Arquivo vazio ou incompleto (download .aria2 não finalizado)',
    );
    expect(reason('No frame queued')).toBe('Fluxo de vídeo corrompido ou incompleto');
    expect(reason('Cannot open file')).toBeNull();
  });

  it('summarizeLogReason: file_error do mpv como fallback sanitizado', () => {
    expect(summarizeLogReason([], 'Cannot open http://x/y.ts')).toBe('Cannot open [url]');
    expect(summarizeLogReason(['[error] curl ok'], 'Timeout')).toBe('Timeout');
    expect(summarizeLogReason([], '')).toBeNull();
    expect(summarizeLogReason([], null)).toBeNull();
  });

  it('summarizeLogReason: linha info não gera motivo (número solto ≠ 5xx)', () => {
    // nitpick rodada 1: `\b5\d{2}\b` casa bitrate 512 kb/s em linha info
    expect(
      summarizeLogReason([
        '[info] ffmpeg v: 1920x1080, bitrate 512 kb/s, 40588 bytes',
        '[error] ffmpeg HTTP error 404 Not Found',
      ]),
    ).toBe('Canal não encontrado no servidor (404)');
    expect(
      summarizeLogReason(['[info] vo/gpu-next bitrate 512 kb/s, stream 500 ms'], null),
    ).toBeNull();
    expect(summarizeLogReason(['[info] Could not resolve hostname x'], null)).toBeNull();
  });

  it('sanitizeLogText: caminhos absolutos e tokens longos também são mascarados', () => {
    expect(sanitizeLogText('Cannot open C:\\Users\\user\\video.mkv')).toBe('Cannot open [path]');
    expect(sanitizeLogText('/home/user/media/filme.mp4 falhou')).toBe('[path] falhou');
    expect(sanitizeLogText('login user:secret@host failed')).toBe('login [cred] failed');
    expect(sanitizeLogText('token abcdefghijklmnopqrstuvwxyz0123456789ABCDEF negado')).toBe(
      'token [token] negado',
    );
    expect(sanitizeLogText('sem segredos aqui')).toBe('sem segredos aqui');
    // nitpick rodada 1: prefixo de subsistema não é caminho — não vira [path]
    expect(sanitizeLogText('vo/gpu-next e application/vnd.mp4 ok')).toBe(
      'vo/gpu-next e application/vnd.mp4 ok',
    );
  });

  // ------------------------------------------------------------ rodada 7 (Marco 5, t_411f6481)

  it('buffer: props de buffer mapeiam para o estado com emit agrupado por throttle', async () => {
    const harness = await makeHarness({ bufferThrottleMs: 40 });
    await playAndLoad(harness);
    const server = lastServer(harness);
    let emits = 0;
    harness.engine.onChange(() => {
      emits += 1;
    });
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: 35 });
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: 62 });
    server.pushEvent({ event: 'property-change', name: 'demuxer-cache-duration', data: 12.34 });
    // o estado reflete o último valor — o emit é que é agrupado pelo throttle
    await waitFor(() => harness.engine.getState().bufferingPercent === 62);
    await waitFor(() => harness.engine.getState().bufferedAheadSec === 12.3);
    await waitFor(() => emits >= 1);
    // dentro da janela de throttle não deve vazar um emit por evento
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(emits).toBeLessThanOrEqual(3);
    const state = harness.engine.getState();
    expect(state.bufferingPercent).toBe(62);
    expect(state.bufferedAheadSec).toBe(12.3);
  });

  it('buffer: valores fora da faixa são clampados; data null vira null', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: 140 });
    await waitFor(() => harness.engine.getState().bufferingPercent === 100);
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: -5 });
    await waitFor(() => harness.engine.getState().bufferingPercent === 0);
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: null });
    await waitFor(() => harness.engine.getState().bufferingPercent === null);
    server.pushEvent({ event: 'property-change', name: 'demuxer-cache-duration', data: null });
    await waitFor(() => harness.engine.getState().bufferedAheadSec === null);
  });

  it('buffer: play(), ended, error e stop zeram bufferingPercent/bufferedAheadSec', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.pushEvent({ event: 'property-change', name: 'cache-buffering-state', data: 50 });
    server.pushEvent({ event: 'property-change', name: 'demuxer-cache-duration', data: 8 });
    await waitFor(() => harness.engine.getState().bufferingPercent === 50);
    // ended: end-file eof zera a observação
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'ended');
    expect(harness.engine.getState().bufferingPercent).toBeNull();
    expect(harness.engine.getState().bufferedAheadSec).toBeNull();
    // error: novo play + valor + end-file error
    await harness.engine.play({ itemId: 'x', title: 'X', streamUrl: 'https://a.b/x.ts' });
    lastServer(harness).pushEvent({
      event: 'property-change',
      name: 'cache-buffering-state',
      data: 70,
    });
    await waitFor(() => harness.engine.getState().bufferingPercent === 70);
    lastServer(harness).pushEvent({ event: 'end-file', reason: 'error' });
    await waitFor(() => harness.engine.getState().status === 'error');
    expect(harness.engine.getState().bufferingPercent).toBeNull();
    // stop: novo play + valor + stop
    await harness.engine.play({ itemId: 'y', title: 'Y', streamUrl: 'https://a.b/y.ts' });
    lastServer(harness).pushEvent({
      event: 'property-change',
      name: 'demuxer-cache-duration',
      data: 12,
    });
    await waitFor(() => harness.engine.getState().bufferedAheadSec === 12);
    await harness.engine.stop();
    expect(harness.engine.getState().bufferedAheadSec).toBeNull();
    // play() novo também zera antes do spawn
    await harness.engine.play({ itemId: 'z', title: 'Z', streamUrl: 'https://a.b/z.ts' });
    lastServer(harness).pushEvent({
      event: 'property-change',
      name: 'cache-buffering-state',
      data: 90,
    });
    await waitFor(() => harness.engine.getState().bufferingPercent === 90);
    await harness.engine.play({ itemId: 'w', title: 'W', streamUrl: 'https://a.b/w.ts' });
    expect(harness.engine.getState().bufferingPercent).toBeNull();
  });

  it('pré-buffer: paused-for-cache antes do file-loaded nunca mostra playing', async () => {
    const harness = await makeHarness();
    await harness.engine.play({ itemId: 'a', title: 'A', streamUrl: 'https://a.b/a.ts' });
    expect(harness.engine.getState().status).toBe('loading');
    const server = lastServer(harness);
    // com --cache-pause-initial=yes o mpv pode pausar para cache ANTES do
    // file-loaded: o estado interno não depende de mediaLoaded
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.engine.getState().status).toBe('loading');
    server.pushEvent({ event: 'file-loaded' });
    // pré-buffer em andamento: segue em buffering, não em playing
    await waitFor(() => harness.engine.getState().status === 'buffering');
    // cache encheu: agora sim playing
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: false });
    await waitFor(() => harness.engine.getState().status === 'playing');
  });

  it('re-buffer durante reprodução: playing → buffering → playing via paused-for-cache', async () => {
    const harness = await makeHarness();
    await playAndLoad(harness);
    const server = lastServer(harness);
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: true });
    await waitFor(() => harness.engine.getState().status === 'buffering');
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: false });
    await waitFor(() => harness.engine.getState().status === 'playing');
  });

  it('reconexão ao vivo: paused-for-cache não tira o buffering da queda', async () => {
    const harness = await makeHarness({ reconnectBackoffMs: [5, 10, 15] });
    await harness.engine.play({
      itemId: 'live-1',
      title: 'Ao vivo',
      streamUrl: 'https://a.b/l.ts',
      category: 'live',
    });
    const server = lastServer(harness);
    server.pushEvent({ event: 'file-loaded' });
    await waitFor(() => harness.engine.getState().status === 'playing');
    server.pushEvent({ event: 'end-file', reason: 'eof' });
    await waitFor(() => harness.engine.getState().status === 'buffering');
    expect(harness.engine.getState().reconnectAttempt).toBe(1);
    // o buffering aqui é da queda, não do cache: não vira playing
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: true });
    server.pushEvent({ event: 'property-change', name: 'paused-for-cache', data: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.engine.getState().status).toBe('buffering');
    expect(harness.engine.getState().reconnectAttempt).toBe(1);
  });
});

function commandName(command: unknown[]): string {
  const first = command[0];
  if (typeof first === 'object' && first !== null) {
    return String((first as Record<string, unknown>)['name'] ?? '');
  }
  return String(first);
}