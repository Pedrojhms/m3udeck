import { spawn } from 'node:child_process';

/**
 * Abstração mínima de spawn usada pelo motor do player (ADR-001 Segurança:
 * sempre `shell: false`). Os testes injetam um fake que satisfaz esta
 * interface sem precisar do `child_process` real.
 */
export interface SpawnedProcess {
  readonly stdout: NodeJS.ReadableStream | null;
  kill(): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): void;
}

export interface SpawnOptions {
  /** Literal `false`: garantia em tempo de compilação de que nunca há shell. */
  shell?: false;
  windowsHide: boolean;
  stdio?: 'ignore' | 'pipe';
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => SpawnedProcess;

export const defaultSpawn: SpawnFn = (command, args, options) =>
  spawn(command, args, {
    shell: options.shell ?? false,
    windowsHide: options.windowsHide,
    stdio: options.stdio ?? 'ignore',
  }) as unknown as SpawnedProcess;