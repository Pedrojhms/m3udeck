import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Token do gateway em modo headless persistido em `dataDir` (nitpick #1 da
 * review do M6): sem persistência, cada restart gerava um token novo e o
 * pareamento do app móvel quebrava a cada reinício. O arquivo `gateway-token`
 * guarda o token hex de 64 chars; um token inválido/corrompido é substituído
 * por um novo (auto-cura).
 */
const TOKEN_FILE = 'gateway-token';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export interface HeadlessToken {
  token: string;
  /** true quando o token foi gerado agora (e impresso no stdout); false quando restaurado. */
  generated: boolean;
}

/**
 * Carrega o token persistido em `dataDir/gateway-token` ou gera um novo e o
 * persiste. Determinístico por diretório: restarts seguintes restauram o
 * mesmo token sem impressão.
 */
export function loadOrGenerateToken(dataDir: string): HeadlessToken {
  const file = path.join(dataDir, TOKEN_FILE);
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim();
    if (TOKEN_PATTERN.test(token)) {
      return { token, generated: false };
    }
  }
  mkdirSync(dataDir, { recursive: true });
  const token = randomBytes(32).toString('hex');
  // N1: escrita atômica (tmp + rename) com mode 0o600 — um crash no meio da
  // escrita não deixa o arquivo truncado (a auto-cura geraria token novo e o
  // pareamento quebraria).
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, token, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    // B-N1: best-effort — rmSync com force não lança quando o .tmp nunca foi
    // criado (writeFileSync falhou antes, ex.: EACCES/ENOENT no open) nem
    // quando já foi removido; assim o erro ORIGINAL é sempre o que sobe.
    rmSync(tmp, { force: true });
    throw error;
  }
  return { token, generated: true };
}