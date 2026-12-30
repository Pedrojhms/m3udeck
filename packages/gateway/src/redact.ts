/**
 * Sanitização da fronteira da LAN (ADR-004 §2): caminhos absolutos
 * Windows/UNC/POSIX, `file://` e credenciais `user:pass@` nunca atravessam
 * o gateway. Vale para o campo `location` de fontes (GET /sources) e para
 * mensagens livres que interpolam a localização da fonte (`lastError` de
 * fontes, `error` de jobs de sync).
 */

/** Placeholder determinístico para caminhos absolutos redigidos. */
const PATH_REDACTED = '[caminho]';

const FILE_URL_RE = /file:\/\/[^\s'"]*/gi;
const USERINFO_RE = /((?:https?:\/\/))[^/\s@]*@/gi;
const WINDOWS_PATH_RE = /\b[A-Za-z]:[\\/][^\s'"]*/g;
const UNC_PATH_RE = /\\\\[^\s'"]+/g;
const POSIX_PATH_RE = /(?<![\w:./])\/[^\s'"]*/g;

/** Remove credenciais `user:pass@` de URLs http(s) (esquema+host+caminho ficam). */
export function redactUrlCredentials(url: string): string {
  return url.replace(USERINFO_RE, '$1');
}

/**
 * `location` de fonte na fronteira da LAN: http(s) perde credenciais;
 * caminhos locais (arquivo, file://, UNC, POSIX) viram string vazia — o
 * Desktop conhece o caminho, a LAN nunca vê.
 */
export function redactLocation(location: string): string {
  if (/^https?:\/\//i.test(location)) return redactUrlCredentials(location);
  return '';
}

/**
 * Sanitiza mensagem livre (`lastError`, `error` de jobs): credenciais são
 * removidas de URLs http(s); `file://` e caminhos absolutos
 * Windows/UNC/POSIX viram `[caminho]`. Idempotente.
 */
export function redactMessage(message: string): string {
  return message
    .replace(FILE_URL_RE, PATH_REDACTED)
    .replace(USERINFO_RE, '$1')
    .replace(WINDOWS_PATH_RE, PATH_REDACTED)
    .replace(UNC_PATH_RE, PATH_REDACTED)
    .replace(POSIX_PATH_RE, PATH_REDACTED);
}