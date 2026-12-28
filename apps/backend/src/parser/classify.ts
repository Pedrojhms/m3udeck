import type { MediaCategory, PlaylistCategoryHint, SeriesEpisodeMeta } from '@iptv/contracts';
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

/**
 * Classificação automática (ADR-002): combina o `categoryHint` da fonte com
 * heurísticas de group-title, nome do item (padrões S01E01/T01E01, palavras-chave)
 * e extensão da URL. Extrai `seriesMeta` quando o padrão de episódio existir.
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

  if (episode !== null) {
    return { category: 'series', seriesMeta };
  }

  const group = entry.groupTitle;
  if (GROUP_SERIES_RE.test(group)) return { category: 'series' };
  if (GROUP_MOVIE_RE.test(group)) return { category: 'movie' };
  if (GROUP_LIVE_RE.test(group)) return { category: 'live' };

  if (EXT_MOVIE_RE.test(entry.streamUrl)) return { category: 'movie' };
  if (EXT_LIVE_RE.test(entry.streamUrl)) return { category: 'live' };

  return { category: 'live' };
}