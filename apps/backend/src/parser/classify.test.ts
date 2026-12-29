import { describe, expect, it } from 'vitest';
import { classifyEntry } from './classify.js';
import type { ParsedEntry } from './m3u.js';

function entry(partial: Partial<ParsedEntry>): ParsedEntry {
  return {
    title: partial.title ?? 'Item',
    streamUrl: partial.streamUrl ?? 'https://stream.example/x.m3u8',
    durationSec: null,
    groupTitle: partial.groupTitle ?? '',
    ...(partial.tvgId !== undefined ? { tvgId: partial.tvgId } : {}),
    ...(partial.headers !== undefined ? { headers: partial.headers } : {}),
  };
}

describe('classifyEntry', () => {
  it('hint explícito força a categoria e ainda extrai seriesMeta', () => {
    const result = classifyEntry(entry({ title: 'Serie X S02E03', groupTitle: 'Qualquer' }), 'live');
    expect(result.category).toBe('live');
    expect(result.seriesMeta).toEqual({ seriesName: 'Serie X', season: 2, episode: 3 });
  });

  it('detecta séries pelo padrão S01E01 no título', () => {
    const result = classifyEntry(entry({ title: 'Breaking Bad S01E02 - Pilo' }), 'auto');
    expect(result.category).toBe('series');
    expect(result.seriesMeta).toEqual({ seriesName: 'Breaking Bad', season: 1, episode: 2 });
  });

  it('detecta séries pelo padrão T01E01', () => {
    const result = classifyEntry(entry({ title: 'The Walking Dead T05E10' }), 'auto');
    expect(result.category).toBe('series');
    expect(result.seriesMeta).toEqual({ seriesName: 'The Walking Dead', season: 5, episode: 10 });
  });

  it('usa palavras-chave do group-title', () => {
    expect(classifyEntry(entry({ groupTitle: 'Séries' }), 'auto').category).toBe('series');
    expect(classifyEntry(entry({ groupTitle: 'Filmes' }), 'auto').category).toBe('movie');
    expect(classifyEntry(entry({ groupTitle: 'VOD Lançamentos' }), 'auto').category).toBe('movie');
    expect(classifyEntry(entry({ groupTitle: 'Canais AO VIVO' }), 'auto').category).toBe('live');
    expect(classifyEntry(entry({ groupTitle: 'Notícias 24h' }), 'auto').category).toBe('live');
  });

  it('usa a extensão da URL como última heurística', () => {
    expect(classifyEntry(entry({ streamUrl: 'https://v.example/filme.mp4' }), 'auto').category).toBe(
      'movie',
    );
    expect(classifyEntry(entry({ streamUrl: 'https://v.example/filme.mkv' }), 'auto').category).toBe(
      'movie',
    );
    expect(classifyEntry(entry({ streamUrl: 'https://v.example/canal.ts' }), 'auto').category).toBe(
      'live',
    );
  });

  it('default é live quando nada indica categoria', () => {
    expect(classifyEntry(entry({ groupTitle: 'Diversos' }), 'auto').category).toBe('live');
  });

  it('marcadores de live vencem series/movie no group-title (falsos positivos reais)', () => {
    // Grupos reais de channels/: canais ao vivo com "filmes/séries/novelas" no nome.
    expect(classifyEntry(entry({ groupTitle: 'CANAIS: FILMES E SÉRIES ✨' }), 'auto').category).toBe(
      'live',
    );
    expect(classifyEntry(entry({ groupTitle: 'Canais ⫸ Novelas 24h' }), 'auto').category).toBe(
      'live',
    );
    expect(classifyEntry(entry({ groupTitle: 'Canais ⫸ Filmes e Séries' }), 'auto').category).toBe(
      'live',
    );
    // Sem marcador de live, as palavras-chave seguem valendo.
    expect(classifyEntry(entry({ groupTitle: 'SÉRIES | NOVELAS' }), 'auto').category).toBe(
      'series',
    );
    expect(classifyEntry(entry({ groupTitle: 'Filmes | Legendados⚡PLUS' }), 'auto').category).toBe(
      'movie',
    );
  });

  it('segmentos de URL (/live/, /movie/, /series/) vencem a heurística de extensão', () => {
    // /movie/ sem .mp4 → movie (a extensão não decide).
    expect(
      classifyEntry(entry({ streamUrl: 'http://cdn.example:80/movie/user/pass/9001' }), 'auto')
        .category,
    ).toBe('movie');
    // /series/*.mp4 sem S01E01 → series sem seriesMeta.
    const series = classifyEntry(
      entry({
        title: 'Trilogia Outrora',
        streamUrl: 'http://cdn.example:80/series/user/pass/8001.mp4',
      }),
      'auto',
    );
    expect(series.category).toBe('series');
    expect(series.seriesMeta).toBeUndefined();
    // /live/*.ts → live.
    expect(
      classifyEntry(
        entry({ streamUrl: 'http://cdn.example:80/live/user/pass/10001.ts' }),
        'auto',
      ).category,
    ).toBe('live');
    // Segmento só no query/fragmento não conta.
    expect(
      classifyEntry(
        entry({ streamUrl: 'http://cdn.example:80/x/10001.ts?cat=movie' }),
        'auto',
      ).category,
    ).toBe('live');
  });

  it('padrão de episódio vence segmento de URL (e extrai seriesMeta)', () => {
    const result = classifyEntry(
      entry({
        title: 'Breaking Bad S01E02',
        streamUrl: 'http://cdn.example:80/live/user/pass/1.ts',
      }),
      'auto',
    );
    expect(result.category).toBe('series');
    expect(result.seriesMeta).toEqual({ seriesName: 'Breaking Bad', season: 1, episode: 2 });
  });
});