import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SpawnFn } from './spawn.js';

/**
 * Descoberta do binário `mpv.exe` (ADR-001):
 * (1) caminho configurado pelo usuário (`configured`),
 * (2) `resources/bin/mpv/mpv.exe` (`bundled`),
 * (3) `mpv.exe` no PATH do Windows (`path`). Sem candidato → `missing_binary`.
 *
 * O layout empacotado é `bin/mpv/` (electron-builder.yml extraResources), mas
 * versões antigas empacotavam em `mpv/` — ambos são aceitos defensivamente
 * para não perder a detecção ao trocar de pacote.
 */

export type BinarySource = 'configured' | 'bundled' | 'path';

export interface DiscoveryInput {
  configuredPath: string | null;
  /** Diretórios raiz onde procurar `bin/mpv/mpv.exe` (ex.: resources do Electron). */
  resourcesDirs: string[];
  env: NodeJS.ProcessEnv;
  fileExists?: (candidate: string) => boolean;
}

export interface DiscoveryResult {
  binaryPath: string | null;
  source: BinarySource | null;
  /**
   * Caminho configurado pelo usuário que não existe e foi ignorado em favor
   * de `bundled`/`path` (explicado nos diagnósticos do motor).
   */
  configuredIgnored: string | null;
}

const MPV_EXECUTABLE = 'mpv.exe';

function defaultFileExists(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function discoverMpvBinary(input: DiscoveryInput): DiscoveryResult {
  const exists = input.fileExists ?? defaultFileExists;

  if (input.configuredPath !== null && input.configuredPath.length > 0) {
    if (exists(input.configuredPath)) {
      return { binaryPath: input.configuredPath, source: 'configured', configuredIgnored: null };
    }
  }

  // Layouts empacotados aceitos: `bin/mpv/mpv.exe` (canônico, ver
  // electron-builder.yml) e o legado `mpv/mpv.exe`.
  const bundledRelatives = [path.join('bin', 'mpv', MPV_EXECUTABLE), path.join('mpv', MPV_EXECUTABLE)];
  for (const dir of input.resourcesDirs) {
    for (const relative of bundledRelatives) {
      const candidate = path.join(dir, relative);
      if (exists(candidate)) {
        return {
          binaryPath: candidate,
          source: 'bundled',
          configuredIgnored:
            input.configuredPath !== null && input.configuredPath.length > 0
              ? input.configuredPath
              : null,
        };
      }
    }
  }

  // Entradas relativas (ex.: ".") ou entre aspas gerariam caminhos relativos
  // ao cwd — risco de binary planting. Ignora não-absolutas e remove aspas.
  const pathEntries = (input.env.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.+)"$/, '$1'))
    .filter((entry) => entry.length > 0 && path.isAbsolute(entry));
  for (const entry of pathEntries) {
    const candidate = path.join(entry, MPV_EXECUTABLE);
    if (exists(candidate)) {
      return {
        binaryPath: candidate,
        source: 'path',
        configuredIgnored:
          input.configuredPath !== null && input.configuredPath.length > 0
            ? input.configuredPath
            : null,
      };
    }
  }

  return {
    binaryPath: null,
    source: null,
    configuredIgnored:
      input.configuredPath !== null && input.configuredPath.length > 0
        ? input.configuredPath
        : null,
  };
}

/** Executa `mpv.exe --version` (shell:false) e retorna a primeira linha, ou null. */
export function probeMpvVersion(binaryPath: string, spawnFn: SpawnFn): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<SpawnFn>;
    try {
      child = spawnFn(binaryPath, ['--version'], { shell: false, windowsHide: true, stdio: 'pipe' });
    } catch {
      resolve(null);
      return;
    }
    const finish = (value: string | null): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, 5000);
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.on('error', () => finish(null));
    child.on('close', () => {
      const firstLine = stdout
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      finish(firstLine ?? null);
    });
  });
}