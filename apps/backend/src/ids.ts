import { createHash } from 'node:crypto';

/**
 * ID determinístico derivado de `sourceId + streamUrl + title` (ADR-002).
 * Preserva favoritos e histórico entre re-sincronizações da mesma fonte.
 */
export function makeItemId(sourceId: string, streamUrl: string, title: string): string {
  const hash = createHash('sha256')
    .update(`${sourceId}\u0000${streamUrl}\u0000${title}`, 'utf8')
    .digest('hex');
  return hash.slice(0, 32);
}

export function newSourceId(): string {
  return createHash('sha256')
    .update(`source\u0000${Date.now()}\u0000${Math.random()}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}