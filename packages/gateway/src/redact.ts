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
// tail of the path to the LAN (review B1). Spaces are therefore INCLUDED in
// the char class: over-redaction (a prose sentence swallowed whole) is the
// safe side of the trade-off. The char class excludes `]` via `\]` — an
// unescaped `]` right after `\\` would close the class and turn the rest of
// the pattern into literals (silent no-op regexes).
const DELIM = `[^'"\\],;()\\[\\]]`;
// The match may end on trimmed spaces (space before a delimiter); the
// placeholder replaces the path and the trimmed whitespace stays in place.
const trimTrailingSpace = (match: string): string => {
  const trimmed = match.replace(/\s+$/, '');
  return PATH_REDACTED + match.slice(trimmed.length);
};

const FILE_URL_RE = new RegExp(`file://${DELIM}*`, 'gi');
// Greedy up to the LAST '@' before the first '/': passwords may contain an
// unencoded '@' (review N2 — 'http://u:***@ss@host' leaked 'ss@host'). '?'
// and '#' are excluded so a query string is never swallowed as userinfo
// (review N4 — 'http://h?x=a@b' leaked past the '?').
const USERINFO_RE = /((?:https?:\/\/))[^/\s?#]*@/gi;
// No \b before the drive letter: it never matches after '_' or a digit
// (review N7 — '_C:\dados\x.m3u' leaked whole). The negative letter
// lookbehind replaces \b's scheme protection: 'http:'/'https:' end in a
// letter before the colon, so they never look like a drive letter.
const WINDOWS_PATH_RE = new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/]${DELIM}*`, 'g');
const UNC_PATH_RE = new RegExp(`\\\\\\\\${DELIM}+`, 'g');
// A lone '/' in prose ("HTTP 404 / Not Found") is not a path — require a
// non-space character right after the slash (review N1).
const POSIX_PATH_RE = new RegExp(`(?<![\\w:./])\\/(?=\\S)${DELIM}*`, 'g');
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

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Separador Windows/Unix intercambiável dentro de literais (review N6). */
const SEP_CLASS = '[\\\\/]';

/**
 * Literal de caminho conhecido → regex case/separator-insensitive que também
 * consome a CONTINUAÇÃO do caminho (review B1 rodada 3): o literal sozinho é
 * trocado por inteiro, mas "C:\base" seguido de "\sub\x.m3u" vazava a cauda
 * pela LAN. A cauda é consumida por segmentos separados por barra
 * (`SEP_CLASS` + classe `DELIM`); no Windows a comparação é sem diferenciar
 * maiúsculas e os separadores `\` e `/` são intercambiáveis (review N6).
 */
const literalRegex = (literal: string): RegExp =>
  new RegExp(
    `${literal
      .split(/[\\/]/)
      .map(escapeRegExp)
      .join(SEP_CLASS)}(?:${SEP_CLASS}${DELIM}*)*`,
    'gi',
  );

/** Literais utilizáveis: não-vazios, não-URL e não-raiz/curtos (review B2). */
const usableLiteral = (path: string): boolean =>
  path.length > 0 &&
  !/^https?:\/\//i.test(path) &&
  path.replace(/[\\/]+$/, '').length > 3;

/**
 * Sanitiza mensagem livre (`lastError`, `error` de jobs). Ordem de redação:
 * 1. credenciais `user:pass@` — ANTES dos literais, para que um literal
 *    curto/raiz (container headless com `HOME=/`) nunca quebre a URL antes
 *    da remoção (review B2);
 * 2. ocorrências LITERAIS de caminhos conhecidos — a própria `location` da
 *    fonte (quando não é http(s)) e `tmpdir()`/`homedir()`: mensagens do
 *    core interpolam o caminho cru, e ele pode conter espaços/delimitadores
 *    que as regex genéricas não cobririam por inteiro (review B1);
 * 3. conteúdo entre aspas que começa por drive/UNC/`/`;
 * 4. regex genéricas: `file://` e caminhos absolutos Windows/UNC/POSIX →
 *    `[caminho]`. Idempotente.
 */
export function redactMessage(message: string, knownPaths: readonly string[] = []): string {
  const literals = [...knownPaths, tmpdir(), homedir()].filter(usableLiteral);
  let out = message.replace(USERINFO_RE, '$1');
  for (const literal of literals) out = out.replace(literalRegex(literal), trimTrailingSpace);
  return out
    .replace(QUOTED_PATH_RE, `$1${PATH_REDACTED}$1`)
    .replace(FILE_URL_RE, trimTrailingSpace)
    .replace(WINDOWS_PATH_RE, trimTrailingSpace)
    .replace(UNC_PATH_RE, trimTrailingSpace)
    .replace(POSIX_PATH_RE, trimTrailingSpace);
}
