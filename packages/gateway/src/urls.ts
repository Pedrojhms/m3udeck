/**
 * Política de URLs na fronteira do gateway (ADR-004 §2): apenas `http:`/`https:`
 * são expostos pela LAN. `file://` e caminhos absolutos Windows/UNC/POSIX nunca
 * saem do gateway — o parser do core aceita esses valores para fontes
 * `kind: 'file'` (allowLocalPaths), mas a projeção BFF os redige. Credenciais
 * embutidas em http(s) (`user:pass@`) são preservadas quando o próprio stream
 * as exige — o gateway não as remove nem as loga.
 */
export function isStreamableUrl(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Redige URLs não-streamáveis em projeções de catálogo (nunca expõe o valor cru). */
export function redactStreamUrl(url: string): string {
  return isStreamableUrl(url) ? url : '';
}