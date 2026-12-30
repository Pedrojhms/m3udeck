import { existsSync, readFileSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrGenerateToken } from '../src/headless-token.js';

/**
 * Nitpick #1 da review do M6: o token headless precisa sobreviver a restarts.
 * Sem persistência, cada boot gerava token novo e o pareamento do app móvel
 * quebrava a cada reinício do gateway.
 */

const tempDirs: string[] = [];

/** Estado do mock de node:fs para os testes do caminho de falha (B-N1). */
const fsState = vi.hoisted(() => ({
  failWrite: null as null | { code: string; message: string },
  failRename: null as null | { code: string; message: string },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const throwIf = (
    failure: null | { code: string; message: string },
  ): void => {
    if (failure !== null) {
      throw Object.assign(new Error(failure.message), { code: failure.code });
    }
  };
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      throwIf(fsState.failWrite);
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      throwIf(fsState.failRename);
      return actual.renameSync(...args);
    },
  };
});

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'm3u-gw-token-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  fsState.failWrite = null;
  fsState.failRename = null;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('loadOrGenerateToken (token headless persistido)', () => {
  it('gera e persiste o token no primeiro uso (generated=true)', () => {
    const dir = makeDir();
    const first = loadOrGenerateToken(dir);
    expect(first.generated).toBe(true);
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(path.join(dir, 'gateway-token'))).toBe(true);
    expect(readFileSync(path.join(dir, 'gateway-token'), 'utf8')).toBe(first.token);
  });

  it('restaura o mesmo token nos restarts seguintes (generated=false)', () => {
    const dir = makeDir();
    const first = loadOrGenerateToken(dir);
    const second = loadOrGenerateToken(dir);
    const third = loadOrGenerateToken(dir);
    expect(second.generated).toBe(false);
    expect(third.generated).toBe(false);
    expect(second.token).toBe(first.token);
    expect(third.token).toBe(first.token);
  });

  it('cria o dataDir quando ainda não existe', () => {
    const dir = path.join(makeDir(), 'nao-existe', 'sub');
    const result = loadOrGenerateToken(dir);
    expect(result.generated).toBe(true);
    expect(existsSync(path.join(dir, 'gateway-token'))).toBe(true);
  });

  it('arquivo corrompido é substituído por um token novo válido', () => {
    const dir = makeDir();
    writeFileSync(path.join(dir, 'gateway-token'), 'token-quebrado', 'utf8');
    const result = loadOrGenerateToken(dir);
    expect(result.generated).toBe(true);
    expect(result.token).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(path.join(dir, 'gateway-token'), 'utf8')).toBe(result.token);
  });

  it('tokens diferentes por diretório (isolamento entre instâncias)', () => {
    const a = loadOrGenerateToken(makeDir());
    const b = loadOrGenerateToken(makeDir());
    expect(a.token).not.toBe(b.token);
  });

  it('N1: escrita atômica não deixa resíduo .tmp no dataDir', () => {
    const dir = makeDir();
    const result = loadOrGenerateToken(dir);
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
    expect(readFileSync(path.join(dir, 'gateway-token'), 'utf8')).toBe(result.token);
  });

  it('B-N1: falha do writeFileSync propaga o erro ORIGINAL e não deixa .tmp', () => {
    const dir = makeDir();
    fsState.failWrite = { code: 'EACCES', message: 'permissão negada' };
    let caught: unknown = null;
    try {
      loadOrGenerateToken(dir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const errno = caught as NodeJS.ErrnoException;
    // O erro que sobe é o do writeFileSync — não um ENOENT do unlink do .tmp.
    expect(errno.code).toBe('EACCES');
    expect(errno.message).toBe('permissão negada');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('B-N1: falha do renameSync propaga o erro ORIGINAL e limpa o .tmp', () => {
    const dir = makeDir();
    fsState.failRename = { code: 'EXDEV', message: 'cross-device link' };
    let caught: unknown = null;
    try {
      loadOrGenerateToken(dir);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const errno = caught as NodeJS.ErrnoException;
    expect(errno.code).toBe('EXDEV');
    expect(errno.message).toBe('cross-device link');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'N-b1: o arquivo do token é gravado com mode 0o600',
    () => {
      const dir = makeDir();
      loadOrGenerateToken(dir);
      const mode = statSync(path.join(dir, 'gateway-token')).mode & 0o777;
      expect(mode).toBe(0o600);
    },
  );
});