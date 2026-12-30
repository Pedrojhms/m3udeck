import type { MediaItem } from '@m3udeck/contracts';
import { GatewayError } from './errors.js';

/** Perfis BFF aceitos em `?profile=` (docs/openapi/v1.yaml). */
export const GATEWAY_PROFILES = ['desktop', 'mobile', 'tv'] as const;

export type GatewayProfile = (typeof GATEWAY_PROFILES)[number];

/** Valida `?profile=`; ausente → desktop; inválido → 400 bad_request. */
export function parseProfile(value: unknown): GatewayProfile {
  if (value === undefined || value === '') return 'desktop';
  if (typeof value === 'string' && (GATEWAY_PROFILES as readonly string[]).includes(value)) {
    return value as GatewayProfile;
  }
  throw new GatewayError('bad_request', `Perfil inválido: ${String(value)}. Use desktop|mobile|tv.`);
}

/**
 * Projeção BFF: mobile/tv recebem só os campos mínimos do MediaItem.
 * `headers` e `seriesMeta` são exclusivos do perfil desktop (contrato);
 * campos opcionais restantes (tvg*, histórico) são preservados.
 */
export function projectItem(item: MediaItem, profile: GatewayProfile): MediaItem {
  if (profile === 'desktop') return item;
  const slim: MediaItem = {
    id: item.id,
    sourceId: item.sourceId,
    title: item.title,
    streamUrl: item.streamUrl,
    category: item.category,
    groupTitle: item.groupTitle,
    isFavorite: item.isFavorite,
  };
  if (item.tvgId !== undefined) slim.tvgId = item.tvgId;
  if (item.tvgName !== undefined) slim.tvgName = item.tvgName;
  if (item.tvgLogo !== undefined) slim.tvgLogo = item.tvgLogo;
  if (item.lastWatchedAt !== undefined) slim.lastWatchedAt = item.lastWatchedAt;
  if (item.lastPositionSec !== undefined) slim.lastPositionSec = item.lastPositionSec;
  return slim;
}