/**
 * Sanitização da fronteira da LAN (ADR-004 §2): caminhos absolutos
 * Windows/UNC/POSIX, `file://` e credenciais `user:pass@` nunca atravessam
 * o gateway. Vale para o campo `location` de fontes (GET /sources) e para
 * mensagens livres que interpolam a localização da fonte (`lastError` de
 * fontes, `error` de jobs de sync).
 */
import { homedir, tmpdir } from 'node:os';

/** Placeholder determinístico para caminhos absolutos redigidos. */
const PATH_REDACTED = '[caminho]';

// Paths are delimited by quotes, commas, semicolons, brackets or parens —
// NOT by whitespace: Windows/UNC/POSIX paths legitimately contain spaces
// ("C:\Meus Listas\canais.m3u"), and stopping at the first space leaked the
// tail of the path to the LAN (review B1). The char class below excludes
// `]` via `\]` — an unescaped `]` right after `\\` would close the class and
// turn the rest of the pattern into literals (silent no-op regexes).
const DELIM = `[^'"\\],;()\\[\\]]`;
// A space continues the path only when the next non-space token is path-like
// (contains '\' or '/'): "C:\Meus Listas\canais.m3u (ver log)" redacts the
// whole path but keeps the prose; "...x.m3u com http://h/y" stops at the
// space because "com" is not path-like.
const SPACE_CONT = `(?:[ ]+(?=[^'"\\s]*[\\\\/])${DELIM}*)*`;
// The match may end on trimmed spaces (space before a delimiter); the
// placeholder replaces the path and the trimmed whitespace stays in place.
const trimTrailingSpace = (match: string): string => {
  const trimmed = match.replace(/\s+$/, '');
  return PATH_REDACTED + match.slice(trimmed.length);
};

const FILE_URL_RE = new RegExp(`file://${DELIM}*`, 'gi');
// Greedy up to the LAST '@' before the first '/': passwords may contain an
// unencoded '@' (review N2 — 'http://u:***@ss@host' leaked 'ss@host').
const USERINFO_RE = /((?:https?:\/\/))[^/\s]*@/gi;
// No \b before the drive letter: it never matches after '_' or a digit
// (review N7 — '_C:\dados\x.m3u' leaked whole). The negative letter
// lookbehind replaces \b's scheme protection: 'http:'/'https:' end in a
// letter before the colon, so they never look like a drive letter.
const WINDOWS_PATH_RE = new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/]${DELIM}*${SPACE_CONT}`, 'g');
const UNC_PATH_RE = new RegExp(`\\\\\\\\${DELIM}+${SPACE_CONT}`, 'g');
// A lone '/' in prose ("HTTP 404 / Not Found") is not a path — require a
// non-space character right after the slash (review N1).
const POSIX_PATH_RE = new RegExp(`(?<![\\w:./])\\/(?=\\S)${DELIM}*${SPACE_CONT}`, 'g');
// Quoted content that starts like a path (drive/UNC/POSIX) is redacted whole,
// even when it contains delimiters (commas, parens) — Node errors like
// "EACCES: permission denied, open 'C:\…\a b.m3u'" (review B1 item b).
const QUOTED_PATH_RE = /(['"])(?=[A-Za-z]:[\\/]|\\\\|\/)[^'"]*\1/g;

/** Remove credenciais `user:pass@` de URLs http(s) (esquema+host+caminho ficam). */
export function redactUrlCredentials(url: string): string {
  return url.replace(USERINFO_RE, '$1');
}

/**
 * `location` de fonte na fronteira da LAN: http(s) perde credenciais;
 * qualquer outra localização (caminho local, file://, UNC, POSIX) vira
 * string vazia — o Desktop conhece o caminho, a LAN nunca vê.
 */
export function redactLocation(location: string): string {
  if (/^https?:\/\//i.test(location)) return redactUrlCredentials(location);
  return '';
}

/**
 * Sanitiza mensagem livre (`lastError`, `error` de jobs). Ordem de redação:
 * 1. ocorrências LITERAIS de caminhos conhecidos — a própria `location` da
 *    fonte (quando não é http(s)) e `tmpdir()`/`homedir()`: mensagens do
 *    core interpolam o caminho cru, e ele pode conter espaços/delimitadores
 *    que as regex genéricas não cobririam por inteiro (review B1);
 * 2. conteúdo entre aspas que começa por drive/UNC/`/`;
 * 3. regex genéricas: `file://`, credenciais `user:pass@` e caminhos
 *    absolutos Windows/UNC/POSIX → `[caminho]`. Idempotente.
 */
export function redactMessage(message: string, knownPaths: readonly string[] = []): string {
  const literals = [...knownPaths, tmpdir(), homedir()]
    .filter((path) => path.length > 0 && !/^https?:\/\//i.test(path))
    .sort((a, b) => b.length - a.length);
  let out = message;
  for (const literal of literals) out = out.split(literal).join(PATH_REDACTED);
  return out
    .replace(QUOTED_PATH_RE, `$1${PATH_REDACTED}$1`)
    .replace(FILE_URL_RE, trimTrailingSpace)
    .replace(USERINFO_RE, '$1')
    .replace(WINDOWS_PATH_RE, trimTrailingSpace)
    .replace(UNC_PATH_RE, trimTrailingSpace)
    .replace(POSIX_PATH_RE, trimTrailingSpace);
}