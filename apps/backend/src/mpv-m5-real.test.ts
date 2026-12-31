import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { MpvIpcClient } from './mpv-ipc.js';
import { VOD_STREAM_LAVF_O } from './player-engine.js';

/**
 * Validação real do Marco 5 contra o mpv 0.42 dev bundled (bin/mpv/mpv.exe,
 * gitignored — presente no repo principal; a worktree herda do caminho
 * absoluto). O fake de pipe não valida nomes de opção: opção desconhecida
 * derruba o spawn com exit 1 e stderr vazio (armadilha 8 do skill).
 *
 * Cobre: (1) o conjunto completo de args de produção — incluindo as flags de
 * cache/pré-buffer do Marco 5 (A) e as de shader cache (C) — é aceito com
 * exit 0; (2) `cache-buffering-state` e `demuxer-cache-duration` chegam via
 * observe_property (forma array, IPC v0.42) com mídia carregada (B).
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CANDIDATES = [
  path.join(repoRoot, 'bin', 'mpv', 'mpv.exe'),
  'F:/Dev/iptv-windows-player/bin/mpv/mpv.exe',
];
const REAL_MPV = CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;

/** Args de produção idênticas ao ensureProcessInner (sem --wid: sem janela). */
function productionArgs(pipeName: string, shaderCacheDir: string, logFile: string): string[] {
  return [
    `--input-ipc-server=${pipeName}`,
    '--hwdec=auto-safe',
    '--gpu-shader-cache=yes',
    `--gpu-shader-cache-dir=${shaderCacheDir}`,
    '--osc=no',
    '--idle=yes',
    '--force-window=yes',
    // RESILIENT_ARGS (Marco 5 A): cache com pausa, 150 MiB à frente,
    // 32 MiB atrás, readahead de 60 s
    '--demuxer-lavf-probesize=50000000',
    '--network-timeout=10',
    '--cache=yes',
    '--cache-pause=yes',
    '--cache-pause-initial=yes',
    '--cache-pause-wait=3',
    '--demuxer-max-bytes=150MiB',
    '--demuxer-max-back-bytes=32MiB',
    '--demuxer-readahead-secs=60',
    // follow-up t_5a821011: linha de base do spawn = VOD_STREAM_LAVF_O
    `--stream-lavf-o=${VOD_STREAM_LAVF_O}`,
    // endurecimento (sem config/scripts externos nem bindings de teclado)
    '--no-config',
    '--load-scripts=no',
    '--ytdl=no',
    '--input-default-bindings=no',
    '--input-vo-keyboard=no',
    '--terminal=no',
    '--user-agent=Lavf/60.16.100',
    '--volume=80',
    '--mute=no',
    `--log-file=${logFile}`,
    '--msg-level=all=v',
  ];
}

const dirsToClean: string[] = [];
afterAll(() => {
  for (const dir of dirsToClean) rmSync(dir, { recursive: true, force: true });
});

describe('mpv real (Marco 5, t_411f6481)', () => {
  it.skipIf(REAL_MPV === null)('conjunto de args de produção é aceito pelo bundled (exit 0)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iptv-m5-flags-'));
    dirsToClean.push(dir);
    const args = productionArgs(
      '\\\\.\\pipe\\iptv-m5-parse',
      path.join(dir, 'shader-cache'),
      path.join(dir, 'mpv.log'),
    );
    const child = spawn(REAL_MPV!, [...args, '--no-config', '--load-scripts=no', '--version'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolve) => {
      child.on('close', resolve);
    });
    // o que valida é o exit 0: opção desconhecida derruba o spawn com exit 1
    // (armadilha 8). O stdout não é asserido porque --terminal=no (parte do
    // conjunto de produção) suprime a saída do --version.
    expect(code, `stderr: ${stderr}`).toBe(0);
  }, 30_000);

  it.skipIf(REAL_MPV === null)(
    'cache-buffering-state e demuxer-cache-duration chegam via observe_property',
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'iptv-m5-obs-'));
      dirsToClean.push(dir);
      const pipeName = `\\\\.\\pipe\\iptv-m5-real-${process.pid}`;
      const args = productionArgs(
        pipeName,
        path.join(dir, 'shader-cache'),
        path.join(dir, 'mpv.log'),
      );
      const child = spawn(REAL_MPV!, args, { stdio: 'ignore', windowsHide: true });
      const client = new MpvIpcClient(pipeName);

      const events: Array<{ name: string; data: unknown }> = [];
      client.onEvent((event) => {
        if (event.event === 'property-change' && typeof event.name === 'string') {
          events.push({ name: event.name, data: event.data });
        }
      });

      try {
        await client.connect();
        await client.send(['observe_property', 0, 'cache-buffering-state']);
        await client.send(['observe_property', 1, 'demuxer-cache-duration']);
        // mídia sintética local: garante o ciclo de carregamento do mpv
        await client.send([
          'loadfile',
          'lavfi://testsrc2=size=320x240:rate=25',
          'replace',
        ]);
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const names = new Set(events.map((event) => event.name));
          if (names.has('cache-buffering-state') && names.has('demuxer-cache-duration')) break;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const names = new Set(events.map((event) => event.name));
        expect(names.has('cache-buffering-state')).toBe(true);
        expect(names.has('demuxer-cache-duration')).toBe(true);
        await client.send(['quit']);
      } finally {
        client.close();
        child.kill();
      }
    },
    30_000,
  );
});