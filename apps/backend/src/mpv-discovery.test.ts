import { Readable } from 'node:stream';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverMpvBinary, probeMpvVersion } from './mpv-discovery.js';
import type { SpawnedProcess } from './spawn.js';

type CloseListener = (code: number | null, signal: string | null) => void;

function fakeProcess(stdoutLines: string[]): SpawnedProcess {
  const closeListeners: CloseListener[] = [];
  const stdout = Readable.from(stdoutLines.map((line) => `${line}\n`));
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

describe('discoverMpvBinary', () => {
  const baseInput = {
    configuredPath: null,
    resourcesDirs: ['F:/repo'],
    env: { PATH: '' } as NodeJS.ProcessEnv,
  };

  it('caminho configurado tem prioridade', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      configuredPath: 'C:/tools/mpv.exe',
      fileExists: (candidate) => candidate === 'C:/tools/mpv.exe',
    });
    expect(result).toEqual({
      binaryPath: 'C:/tools/mpv.exe',
      source: 'configured',
      configuredIgnored: null,
    });
  });

  it('configurado inexistente cai para resources/bin/mpv', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      configuredPath: 'C:/tools/sumiu.exe',
      fileExists: (candidate) => candidate === path.join('F:/repo', 'bin', 'mpv', 'mpv.exe'),
    });
    expect(result).toEqual({
      binaryPath: path.join('F:/repo', 'bin', 'mpv', 'mpv.exe'),
      source: 'bundled',
      // configurado que não existe é reportado nos diagnostics (nitpick 2)
      configuredIgnored: 'C:/tools/sumiu.exe',
    });
  });

  it('layout legado mpv/ (sem bin/) também é detectado como bundled', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      fileExists: (candidate) => candidate === path.join('F:/repo', 'mpv', 'mpv.exe'),
    });
    expect(result).toEqual({
      binaryPath: path.join('F:/repo', 'mpv', 'mpv.exe'),
      source: 'bundled',
      configuredIgnored: null,
    });
  });

  it('bin/mpv/ tem prioridade sobre o legado mpv/', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      fileExists: (candidate) =>
        candidate === path.join('F:/repo', 'bin', 'mpv', 'mpv.exe') ||
        candidate === path.join('F:/repo', 'mpv', 'mpv.exe'),
    });
    expect(result.binaryPath).toBe(path.join('F:/repo', 'bin', 'mpv', 'mpv.exe'));
  });

  it('entradas relativas do PATH são ignoradas (binary planting, nitpick 1)', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      env: { PATH: '.;C:\\mpv' } as NodeJS.ProcessEnv,
      fileExists: (candidate) => candidate === path.join('C:\\mpv', 'mpv.exe'),
    });
    expect(result).toEqual({
      binaryPath: path.join('C:\\mpv', 'mpv.exe'),
      source: 'path',
      configuredIgnored: null,
    });
  });

  it('entrada do PATH entre aspas é aceita (nitpick 1)', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      env: { PATH: '"C:\\Program Files\\mpv";C:\\Windows' } as NodeJS.ProcessEnv,
      fileExists: (candidate) => candidate === path.join('C:\\Program Files\\mpv', 'mpv.exe'),
    });
    expect(result.source).toBe('path');
  });

  it('resources ausente cai para o PATH do Windows', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      env: { PATH: `C:\\Windows;C:\\Program Files\\mpv` } as NodeJS.ProcessEnv,
      fileExists: (candidate) => candidate === path.join('C:\\Program Files\\mpv', 'mpv.exe'),
    });
    expect(result).toEqual({
      binaryPath: path.join('C:\\Program Files\\mpv', 'mpv.exe'),
      source: 'path',
      configuredIgnored: null,
    });
  });

  it('nada encontrado → binaryPath null (missing_binary)', () => {
    const result = discoverMpvBinary({
      ...baseInput,
      env: { PATH: 'C:\\Windows' } as NodeJS.ProcessEnv,
      fileExists: () => false,
    });
    expect(result).toEqual({
      binaryPath: null,
      source: null,
      configuredIgnored: null,
    });
  });
});

describe('probeMpvVersion', () => {
  it('retorna a primeira linha de --version', async () => {
    const version = await probeMpvVersion('C:/mpv/mpv.exe', () =>
      fakeProcess(['mpv 0.39.0-1-gabc', 'Copyright (C) 2024']),
    );
    expect(version).toBe('mpv 0.39.0-1-gabc');
  });

  it('spawn que falha → null', async () => {
    const version = await probeMpvVersion('C:/mpv/mpv.exe', () => {
      throw new Error('ENOENT');
    });
    expect(version).toBeNull();
  });

  it('processo sem stdout → null', async () => {
    const version = await probeMpvVersion('C:/mpv/mpv.exe', () => ({
      stdout: null,
      kill: () => undefined,
      on: (event: 'error' | 'close', listener: ((error: Error) => void) | CloseListener) => {
        if (event === 'close') {
          queueMicrotask(() => (listener as CloseListener)(null, null));
        }
      },
    }));
    expect(version).toBeNull();
  });
});