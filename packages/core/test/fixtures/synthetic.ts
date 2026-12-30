import type { PlaylistSource } from '@m3udeck/contracts';

/**
 * Fixtures sintéticas dos testes do core (decisão M6-CORE: nenhum teste toca
 * `channels/` real nem Electron — playlists geradas em memória).
 */

export interface SyntheticPlaylistOptions {
  /** Quantidade de entradas #EXTINF. */
  count: number;
  /** Prefixo aplicado a título e URL (permite distinguir fontes no mesmo store). */
  urlPrefix?: string;
}

/**
 * Gera um M3U sintético com `count` entradas: grupos cíclicos
 * Notícias/Esportes/Variedades, títulos `Canal [prefixo ]NNNNNN` e URLs
 * `https://stream.example/[prefixo/]canal-N.m3u8`.
 */
export function buildSyntheticPlaylist(options: SyntheticPlaylistOptions): string {
  const { count, urlPrefix } = options;
  const lines: string[] = ['#EXTM3U'];
  for (let i = 0; i < count; i += 1) {
    const group = i % 3 === 0 ? 'Notícias' : i % 3 === 1 ? 'Esportes' : 'Variedades';
    const padded = String(i).padStart(6, '0');
    const title = urlPrefix === undefined ? `Canal ${padded}` : `Canal ${urlPrefix} ${padded}`;
    const urlPath = urlPrefix === undefined ? `canal-${i}` : `${urlPrefix}/canal-${i}`;
    lines.push(`#EXTINF:-1 group-title="${group}",${title}`);
    lines.push(`https://stream.example/${urlPath}.m3u8`);
  }
  return lines.join('\n');
}

/** Fonte de playlist sintética (kind file) para testes de store/sync/catálogo. */
export function makeSyntheticSource(id: string, file: string): PlaylistSource {
  return {
    id,
    name: `Fonte ${id}`,
    kind: 'file',
    location: file,
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
  };
}
