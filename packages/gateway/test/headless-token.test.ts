import { existsSync, readFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrGenerateToken } from '../src/headless-token.js';

/**
 * Nitpick #1 da review do M6: o token headless precisa sobreviver a restarts.
 * Sem persistência, cada boot gerava token novo e o pareamento do app móvel
 * quebrava a cada reinício do gateway.
 */

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'm3u-gw-token-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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
});