import type { StreamHttpHeaders } from '@iptv/contracts';

/**
 * Sanitização de entradas do player (ADR-001 Segurança):
 * - URLs de stream: somente `http:`/`https:` ou caminho local absoluto;
 *   rejeita strings iniciadas por `-` (argument injection no mpv) e
 *   caracteres de controle.
 * - Headers HTTP: remove caracteres de controle e vírgulas (o mpv separa
 *   campos por vírgula em `--http-header-fields`).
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

function isAbsoluteLocalPath(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')
  );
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
  if (isAbsoluteLocalPath(url)) {
    return url;
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('URL de stream inválida');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Esquema de stream não permitido: ${parsed.protocol}//`);
    }
    return url;
  }
  if (!isAbsoluteLocalPath(url)) {
    throw new Error('URL de stream inválida');
  }
  return url;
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

/** Monta o valor de `--http-header-fields` (campos separados por vírgula). */
export function buildHttpHeaderFields(headers?: StreamHttpHeaders): string | undefined {
  const parts: string[] = [];
  if (headers?.userAgent !== undefined) parts.push(`User-Agent: ${headers.userAgent}`);
  if (headers?.referrer !== undefined) parts.push(`Referer: ${headers.referrer}`);
  return parts.length > 0 ? parts.join(',') : undefined;
}