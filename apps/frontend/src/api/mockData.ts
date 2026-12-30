import type {
  MediaCategory,
  MediaItem,
  PlayerViewportBounds,
  PlaylistSource,
  UpdateMode,
} from '@m3udeck/contracts';

export interface MockOptions {
  /** Total de itens gerados no catálogo demo (padrão 320). */
  itemCount?: number;
  /** Quando definido, gera todos os itens apenas nesta categoria (útil para testes de virtualização). */
  onlyCategory?: MediaCategory;
  /** Simula a presença (ou ausência) do binário mpv no motor do player. */
  engineAvailable?: boolean;
  /** Caminho do binário mpv reportado pelo motor. */
  binaryPath?: string | null;
  /** Caminho retornado por `playlists.pickLocalFile()` e `player.pickBinaryPath()`. */
  pickFilePath?: string | null;
  pickBinaryPathValue?: string | null;
  /** Duração reportada ao reproduzir (VOD). `null` simula canal ao vivo (sem seek). Padrão 3600. */
  durationSec?: number | null;
  /** Trecho pré-carregado reportado ao reproduzir (faixa de buffer da seek). Padrão null. */
  bufferedAheadSec?: number | null;
  /** Milissegundos entre o estado `loading` e `playing` após `play()`. Padrão 0. */
  playLoadingMs?: number;
  /** Quando definido, o próximo `play()` falha com esta mensagem (consumida na primeira tentativa). */
  failPlayWith?: string;
  /**
   * Simula um binário configurado que não é mpv: `setBinaryPath` marca o
   * caminho como inválido (`status: 'invalid_binary'`, `available: false`).
   */
  invalidBinary?: boolean;
  /** Callback invocado a cada `player.setViewport()` (permite asserções de sincronização). */
  viewportListener?: (bounds: PlayerViewportBounds) => void;
  /**
   * Quantidade de grupos gerados para itens ao vivo (padrão 5). Valores
   * grandes exercitam `listGroups` com centenas de grupos.
   */
  groupCount?: number;
  /**
   * Mensagem de falha do próximo `syncSource` (consumida na primeira
   * tentativa): simula falha de download grande (timeout de chunk, disco
   * cheio) — a fonte recebe `lastError` e o re-sync seguinte funciona.
   */
  failSyncWith?: string;
  /**
   * Atraso (ms) entre as fases do progresso de sync emitido pelo mock
   * (padrão 0). Valores maiores deixam os estados intermediários
   * determinísticos para testes de UI.
   */
  syncProgressDelayMs?: number;
  /** Simula atualização disponível (padrão false → status `'not-available'`). */
  updateAvailable?: boolean;
  /** Versão da atualização disponível (padrão `'0.2.0'`). */
  updateVersion?: string;
  /** Notas da release da atualização disponível. */
  updateNotes?: string;
  /** Formato de distribuição reportado pelo mock (padrão `'nsis'`). */
  updateMode?: UpdateMode;
  /** Quando definido, `update.check()` devolve status `'error'` com esta mensagem. */
  updateError?: string;
  /**
   * Quando definido, `update.install()` falha: emite evento `'error'` com
   * `result.error` igual a esta mensagem (simula falha de auto-update NSIS).
   */
  updateInstallError?: string;
  /**
   * Estado inicial do gateway mock (contrato M6): espelha o comportamento do
   * `GatewayHost` real — off por padrão, token 64-hex gerado no primeiro
   * enable, URL LAN derivada de `ip`. `ip: null` simula IP não resolvido
   * (`url: null`, sem QR).
   */
  gateway?: {
    enabled?: boolean;
    port?: number;
    /** IPv4 LAN reportado na URL de pareamento (padrão `'192.168.0.25'`). */
    ip?: string | null;
    /** Erro de bind/inicialização estático exposto em `status.error`. */
    error?: string | null;
    /** Token inicial (padrão: vazio; gerado no primeiro enable). */
    token?: string;
  };
}

export const DEMO_SOURCE_ID = 'src-demo';
export const DEMO_LOCAL_SOURCE_ID = 'src-demo-local';

const FIXED_NOW = Date.parse('2026-12-28T12:00:00.000Z');

const LIVE_GROUPS = ['Notícias', 'Esportes', 'Infantil', 'Documentários', 'Geral'];
const MOVIE_GROUPS = ['Ação', 'Comédia', 'Drama', 'Ficção Científica', 'Terror'];
const SERIES_GROUPS = ['Séries Nacionais', 'Séries Estrangeiras', 'Animação'];
const SERIES_NAMES = ['Estrada Verde', 'Horizonte Negro', 'Café Central', 'Vozes do Porto', 'Rede Livre'];
const MOVIE_ADJECTIVES = ['Última', 'Silenciosa', 'Vermelha', 'Distante', 'Oculta'];
const MOVIE_NOUNS = ['Fronteira', 'Maré', 'Testemunha', 'Sentença', 'Órbita'];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isoDaysAgo(days: number): string {
  return new Date(FIXED_NOW - days * 86_400_000).toISOString();
}

function categoryForIndex(index: number, only?: MediaCategory): MediaCategory {
  if (only) return only;
  const bucket = index % 10;
  if (bucket < 5) return 'live';
  if (bucket < 8) return 'movie';
  return 'series';
}

function makeItem(
  sourceId: string,
  index: number,
  category: MediaCategory,
  seedOffset: number,
  groupCount?: number,
): MediaItem {
  const rand = mulberry32(seedOffset + index * 7919);
  const id = `mock-${sourceId}-${category}-${index}`;
  const base: MediaItem = {
    id,
    sourceId,
    title: '',
    streamUrl: '',
    category,
    groupTitle: '',
    isFavorite: index % 9 === 4,
  };

  if (category === 'live') {
    const group =
      groupCount != null && groupCount > LIVE_GROUPS.length
        ? `Grupo ${((index % groupCount) + 1).toString().padStart(3, '0')}`
        : (LIVE_GROUPS[index % LIVE_GROUPS.length] ?? 'Geral');
    base.title = `Canal ${index + 1} HD`;
    base.groupTitle = group;
    base.tvgId = `canal${index + 1}@demo.local`;
    base.tvgName = base.title;
    base.streamUrl = `https://stream.demo.local/live/${index + 1}.m3u8`;
    if (rand() < 0.5) base.tvgLogo = `https://logos.demo.local/canal-${index + 1}.png`;
  } else if (category === 'movie') {
    const adj = MOVIE_ADJECTIVES[index % MOVIE_ADJECTIVES.length] ?? 'Distante';
    const noun = MOVIE_NOUNS[Math.floor(index / MOVIE_ADJECTIVES.length) % MOVIE_NOUNS.length] ?? 'Maré';
    base.title = `${adj} ${noun}`;
    base.groupTitle = MOVIE_GROUPS[index % MOVIE_GROUPS.length] ?? 'Drama';
    base.streamUrl = `https://stream.demo.local/movies/${index + 1}.mp4`;
    base.headers = { userAgent: 'M3UDeck/1.0' };
  } else {
    const seriesName = SERIES_NAMES[index % SERIES_NAMES.length] ?? 'Rede Livre';
    const season = (index % 3) + 1;
    const episode = (index % 12) + 1;
    base.title = `${seriesName} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
    base.groupTitle = SERIES_GROUPS[index % SERIES_GROUPS.length] ?? 'Séries Nacionais';
    base.seriesMeta = { seriesName, season, episode };
    base.streamUrl = `https://stream.demo.local/series/${index + 1}.mkv`;
  }

  if (index % 5 === 0) {
    base.lastWatchedAt = isoDaysAgo(index % 30);
    base.lastPositionSec = 60 + (index % 900);
  }
  return base;
}

export function generateDemoItems(
  sourceId: string,
  count: number,
  only?: MediaCategory,
  groupCount?: number,
): MediaItem[] {
  const items: MediaItem[] = [];
  for (let index = 0; index < count; index += 1) {
    items.push(makeItem(sourceId, index, categoryForIndex(index, only), sourceId.length * 104729, groupCount));
  }
  return items;
}

export function makeDemoSources(): PlaylistSource[] {
  return [
    {
      id: DEMO_SOURCE_ID,
      name: 'Demo Remota (URL)',
      kind: 'url',
      location: 'https://playlists.demo.local/iptv-demo.m3u8',
      categoryHint: 'auto',
      enabled: true,
      autoRefresh: true,
      lastSyncedAt: isoDaysAgo(1),
      itemCount: 0,
      lastError: null,
    },
    {
      id: DEMO_LOCAL_SOURCE_ID,
      name: 'Demo Local (arquivo)',
      kind: 'file',
      location: 'C:\\Users\\demo\\Playlists\\local.m3u8',
      categoryHint: 'live',
      enabled: false,
      autoRefresh: false,
      lastSyncedAt: null,
      itemCount: 0,
      lastError: null,
    },
  ];
}