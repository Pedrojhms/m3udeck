import { fileURLToPath } from 'node:url';
import type { StreamHttpHeaders } from '@m3udeck/contracts';

/**
 * Sanitização de entradas do player (ADR-001 Segurança):
 * - URLs de stream: somente `http:`/`https:` ou caminho local absoluto de
 *   unidade (arquivo importado explicitamente); `file://` é convertido para
 *   caminho local e revalidado; caminhos UNC são rejeitados
 *   (o Windows enviaria o hash NTLM do usuário ao servidor SMB); rejeita
 *   strings iniciadas por `-` (argument injection no mpv) e caracteres de
 *   controle.
 * - Headers HTTP: remove caracteres de controle e vírgulas; viram flags
 *   dedicadas `--user-agent=`/`--referrer=` no spawn (sem parsing de lista).
 */

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code > 0x1f && code !== 0x7f) out += value[index];
  }
  return out;
}

function isDriveAbsoluteLocalPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/');
}

export function sanitizeStreamUrl(raw: string): string {
  const url = raw.trim();
  if (url.length === 0) {
    throw new Error('URL de stream vazia');
  }
  if (url.startsWith('-')) {
    throw new Error('URL de stream não pode iniciar com "-"');
  }
  if (hasControlChars(url)) {
    throw new Error('URL de stream contém caracteres de controle');
  }
  // No Windows "/" também é separador de caminho: "//host/share" e
  // "/\host\share" chegam ao mpv como UNC (assim como "\\?\..." e "\\.\...")
  // e vazam o hash NTLM do usuário ao servidor SMB.
  if (/^[\\/]{2}/.test(url)) {
    throw new Error('Caminho UNC não permitido (risco de vazamento NTLM)');
  }
  if (isDriveAbsoluteLocalPath(url)) {
    return url;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('URL de stream inválida');
    }
    if (parsed.protocol === 'file:') {
      // O parser de playlist aceita file://; o motor converte para caminho
      // local e revalida (inclusive UNC disfarçado de host).
      let local: string;
      try {
        local = fileURLToPath(parsed);
      } catch {
        throw new Error('URL de stream inválida');
      }
      if (/^[\\/]{2}/.test(local) || !isDriveAbsoluteLocalPath(local)) {
        throw new Error('Caminho UNC não permitido (risco de vazamento NTLM)');
      }
      return local;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Esquema de stream não permitido: ${parsed.protocol}`);
    }
    return url;
  }
  throw new Error('URL de stream inválida');
}

function cleanHeaderValue(value: string): string {
  return stripControlChars(value).replace(/,/g, ' ').trim();
}

export function sanitizeHttpHeaders(headers?: StreamHttpHeaders): StreamHttpHeaders | undefined {
  if (headers === undefined) return undefined;
  const out: StreamHttpHeaders = {};
  if (headers.userAgent !== undefined) {
    const cleaned = cleanHeaderValue(headers.userAgent);
    if (cleaned.length > 0) out.userAgent = cleaned;
  }
  if (headers.referrer !== undefined) {
    const cleaned = cleanHeaderValue(headers.referrer);
    if (cleaned.length > 0) out.referrer = cleaned;
  }
  return out.userAgent !== undefined || out.referrer !== undefined ? out : undefined;
}

/** Flags dedicadas do mpv para headers HTTP (evita o parsing de `--http-header-fields`). */
export function buildHeaderArgs(headers?: StreamHttpHeaders): string[] {
  const args: string[] = [];
  if (headers?.userAgent !== undefined) args.push(`--user-agent=${headers.userAgent}`);
  if (headers?.referrer !== undefined) args.push(`--referrer=${headers.referrer}`);
  return args;
}