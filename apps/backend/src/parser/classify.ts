import type { MediaCategory, PlaylistCategoryHint, SeriesEpisodeMeta } from '@m3udeck/contracts';
import type { ParsedEntry } from './m3u.js';

export interface ClassificationResult {
  category: MediaCategory;
  seriesMeta?: SeriesEpisodeMeta;
}

const EPISODE_RE = /\b([ST])(\d{1,2})\s*[.\-_ ]?E(\d{1,3})\b/i;
const GROUP_SERIES_RE = /(s[ée]ries|series|tv\s*shows?|novelas|dramas|epis[óo]dios)/i;
const GROUP_MOVIE_RE = /(filmes|movies?|vod|cinema|lan[çc]amentos)/i;
const GROUP_LIVE_RE = /(canais|channels|ao\s*vivo|not[íi]cias|news|esportes|sports|infantil|kids|desenhos|music|24h|tv\s*aberta)/i;
const EXT_MOVIE_RE = /\.(mp4|mkv|avi|mov|m4v)(\?|#|$)/i;
const EXT_LIVE_RE = /\.(m3u8|ts)(\?|#|$)/i;

/**
 * Segmentos de caminho que indicam a categoria antes da heurística de
 * extensão: playlists reais (Xtream_codes etc.) usam `/live/`, `/movie/`
 * e `/series/` no caminho da URL.
 */
const URL_SEGMENT_RE = /(?:^|[\\/])(live|movie|movies|series)(?:[\\/]|$)/i;

function extractSeriesMeta(title: string): { seriesName: string; season: number; episode: number } | null {
  const match = EPISODE_RE.exec(title);
  if (!match) return null;
  const season = Number.parseInt(match[2]!, 10);
  const episode = Number.parseInt(match[3]!, 10);
  const seriesName = title
    .slice(0, match.index)
    .replace(/[\s\-_[]+$/, '')
    .trim();
  return { seriesName, season, episode };
}

/** Categoria indicada por segmento de URL (`/live/`, `/movie/`, `/series/`), ou null. */
function categoryFromUrlSegment(streamUrl: string): MediaCategory | null {
  // Só o caminho importa: query/fragmento não contam como segmento.
  const pathPart = streamUrl.replace(/[?#].*$/, '');
  const match = URL_SEGMENT_RE.exec(pathPart);
  if (match === null) return null;
  const segment = match[1]!.toLowerCase();
  if (segment === 'live') return 'live';
  if (segment === 'movie' || segment === 'movies') return 'movie';
  return 'series';
}

/**
 * Classificação automática (ADR-002): combina o `categoryHint` da fonte com
 * heurísticas, na ordem: padrão de episódio no título > segmento de URL
 * (`/live/`, `/movie/`, `/series/`) > palavras-chave do group-title (marcadores
 * de live vencem series/movie — "CANAIS: FILMES E SÉRIES" é canal ao vivo) >
 * extensão da URL > default `live`. Extrai `seriesMeta` quando o padrão de
 * episódio existir.
 */
export function classifyEntry(entry: ParsedEntry, hint: PlaylistCategoryHint): ClassificationResult {
  const episode = extractSeriesMeta(entry.title);
  const seriesMeta: SeriesEpisodeMeta | undefined = episode
    ? {
        seriesName: episode.seriesName,
        season: episode.season,
        episode: episode.episode,
      }
    : undefined;

  if (hint !== 'auto') {
    return { category: hint, seriesMeta };
  }

  // 1. Padrão de episódio no título vence tudo.
  if (episode !== null) {
    return { category: 'series', seriesMeta };
  }

  // 2. Segmento de URL (`/live/`, `/movie/`, `/series/`) antes da extensão.
  const urlSegment = categoryFromUrlSegment(entry.streamUrl);
  if (urlSegment !== null) return { category: urlSegment };

  // 3. Palavras-chave do group-title: marcadores de live primeiro — grupos
  // como "CANAIS: FILMES E SÉRIES" ou "Canais ⫸ Novelas 24h" são canais ao
  // vivo, não séries/filmes.
  const group = entry.groupTitle;
  if (GROUP_LIVE_RE.test(group)) return { category: 'live' };
  if (GROUP_SERIES_RE.test(group)) return { category: 'series' };
  if (GROUP_MOVIE_RE.test(group)) return { category: 'movie' };

  // 4. Extensão da URL como última heurística.
  if (EXT_MOVIE_RE.test(entry.streamUrl)) return { category: 'movie' };
  if (EXT_LIVE_RE.test(entry.streamUrl)) return { category: 'live' };

  // 5. Default.
  return { category: 'live' };
}