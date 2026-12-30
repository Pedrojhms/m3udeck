import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CatalogService,
  PlaylistService,
  Store,
  SyncService,
  type MediaItem,
  type PlaylistSource,
  type RemoteStreamOpener,
} from '@m3udeck/core';
import { createGateway, type GatewayServer } from '../src/index.js';
import type { SyncJobView } from '../src/jobs.js';

const TOKEN = 'b'.repeat(64);
const AUTH = { 'Authorization': `Bearer ${TOKEN}` };

/** Playlist sintética: 3 canais ao vivo (um com headers), 1 filme, 1 série. */
const SYNTHETIC_M3U = `#EXTM3U
#EXTINF:0 tvg-id="c1" tvg-name="Canal Um" tvg-logo="http://x/logo1.png" group-title="Notícias",Canal Um
#EXTVLCOPT:http-user-agent=UA/1
#EXTVLCOPT:http-referrer=http://ref.example
http://stream.local/live1
#EXTINF:0 tvg-id="c2" group-title="Notícias",Canal Dois
http://stream.local/live2
#EXTINF:0 tvg-id="c3" group-title="Esportes",Canal Três
http://stream.local/live3
#EXTINF:0 group-title="Filmes",Filme A
http://stream.local/movie-a
#EXTINF:0 group-title="Séries",Serie B S01E01
http://stream.local/series-b
`;

/**
 * Fixture de regressão (BLOCKERs rodadas 1–2): fontes kind 'file' rodam o
 * parser com allowLocalPaths, então file:// e caminhos absolutos
 * Windows/UNC/POSIX chegam ao Store como streamUrl — e o parser aceita
 * qualquer valor de tvg-logo para qualquer fonte. A fronteira do gateway
 * nunca expõe nenhum desses valores (streamUrl nem tvgLogo).
 */
const LOCAL_PATHS_M3U = `#EXTM3U
#EXTINF:0 group-title="Locais" tvg-logo="file:///C:/Users/joe/Pictures/logo.png",Arquivo Local
file:///C:/videos/arquivo.mkv
#EXTINF:0 group-title="Locais" tvg-logo="C:\\logos\\x.png",Caminho Windows
C:\\videos\\windows.mkv
#EXTINF:0 group-title="Locais" tvg-logo="\\\\servidor\\share\\x.png",Caminho UNC
\\\\servidor\\share\\unc.mkv
#EXTINF:0 group-title="Locais" tvg-logo="/media/x.png",Caminho POSIX
/media/posix.mkv
#EXTINF:0 group-title="Locais" tvg-logo="http://x/logo.png",HTTP Ok
http://stream.local/ok
`;

/** Opener controlável: atraso mutável para abrir a janela de 429 no teste. */
let openerDelayMs = 0;
/** Quando o location contém este marcador, o opener falha com mensagem suja. */
let openerFailLocation: string | null = null;
/** Quando definido, o opener lança esta mensagem verbatim (formato erro Node). */
let openerThrowMessage: string | null = null;
const opener: RemoteStreamOpener = {
  async openRemoteStream(
    location: string,
  ): Promise<{ body: AsyncIterable<Uint8Array>; totalBytes: number | undefined }> {
    if (openerThrowMessage !== null) throw new Error(openerThrowMessage);
    if (openerFailLocation !== null && location.includes(openerFailLocation)) {
      // Mensagem "suja" de propósito: credencial na URL + caminho absoluto Windows.
      throw new Error(`Falha ao baixar ${location} em C:\\dados\\x.m3u`);
    }
    if (openerDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, openerDelayMs));
    const bytes = new TextEncoder().encode(SYNTHETIC_M3U);
    async function* body(): AsyncGenerator<Uint8Array> {
      yield bytes;
    }
    return { body: body(), totalBytes: bytes.byteLength };
  },
};

let dir: string;
let store: Store;
let playlists: PlaylistService;
let catalog: CatalogService;
let server: GatewayServer;
let base: string;
let actualPort: number;
let localSourceId: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'm3u-gw-'));
  writeFileSync(join(dir, 'lib.m3u'), SYNTHETIC_M3U, 'utf8');
  store = new Store(dir);
  playlists = new PlaylistService(store, new SyncService(store, opener));
  catalog = new CatalogService(store);
  const source = playlists.addSource({ kind: 'file', name: 'Local', location: join(dir, 'lib.m3u') });
  localSourceId = source.id;
  await playlists.syncSource(source.id);
  server = createGateway({
    playlists,
    catalog,
    store,
    token: TOKEN,
    port: 0,
    version: '9.9.9-test',
  });
  actualPort = await server.listen();
  base = `http://127.0.0.1:${actualPort}`;
});

afterAll(async () => {
  await server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { ...AUTH, ...(init?.headers ?? {}) } });
}

async function expectError(res: Response, code: string, status: number): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error?: { code?: string; message?: string } };
  expect(body.error?.code).toBe(code);
  expect(typeof body.error?.message).toBe('string');
}

async function catalogItems(query = ''): Promise<MediaItem[]> {
  const res = await get(`/api/v1/catalog${query}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { items: MediaItem[] };
  return body.items;
}

async function waitForJob(id: string, timeoutMs = 5000): Promise<SyncJobView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await get(`/api/v1/jobs/${id}`);
    expect(res.status).toBe(200);
    const job = (await res.json()) as SyncJobView;
    if (job.state === 'done' || job.state === 'error') return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`job ${id} não terminou a tempo`);
}

describe('gateway /api/v1', () => {
  it('health é pública (sem token)', async () => {
    const res = await fetch(`${base}/api/v1/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('exige Bearer token nas rotas protegidas', async () => {
    await expectError(await fetch(`${base}/api/v1/info`), 'unauthorized', 401);
    await expectError(
      await fetch(`${base}/api/v1/info`, { headers: { Authorization: 'Bearer errado' } }),
      'unauthorized',
      401,
    );
    await expectError(
      await fetch(`${base}/api/v1/info`, { headers: { Authorization: 'Basic abc' } }),
      'unauthorized',
      401,
    );
  });

  it('GET /info expõe versão, porta efetiva e capabilities', async () => {
    const res = await get('/api/v1/info');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version: string;
      gateway: { port: number; profile: string };
      capabilities: { profiles: string[]; sync: boolean; favorite: boolean; history: boolean; stream: boolean };
      status: string;
    };
    expect(body.version).toBe('9.9.9-test');
    expect(body.gateway.port).toBe(actualPort);
    expect(body.gateway.profile).toBe('desktop');
    expect(body.capabilities.profiles).toEqual(['desktop', 'mobile', 'tv']);
    expect(body.capabilities).toMatchObject({ sync: true, favorite: true, history: true, stream: true });
    expect(body.status).toBe('ok');
  });

  it('GET /info aceita ?profile= e rejeita perfil inválido', async () => {
    const tv = await get('/api/v1/info?profile=tv');
    expect(((await tv.json()) as { gateway: { profile: string } }).gateway.profile).toBe('tv');
    await expectError(await get('/api/v1/info?profile=bogus'), 'bad_request', 400);
  });

  it('GET /sources lista as fontes', async () => {
    const res = await get('/api/v1/sources');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: PlaylistSource[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.name).toBe('Local');
    expect(body.items[0]?.kind).toBe('file');
    expect(body.items[0]?.itemCount).toBe(5);
  });

  it('GET /catalog pagina por padrão (limit 100) e ordena título/origem', async () => {
    const res = await get('/api/v1/catalog');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: MediaItem[]; total: number; offset: number; limit: number };
    expect(body.total).toBe(5);
    expect(body.offset).toBe(0);
    expect(body.limit).toBe(100);
    expect(body.items).toHaveLength(5);
  });

  it('GET /catalog filtra por categoria, grupo e busca FTS5', async () => {
    const live = await catalogItems('?category=live');
    expect(live).toHaveLength(3);
    expect(live.every((item) => item.category === 'live')).toBe(true);

    const news = await catalogItems('?groupTitle=Not%C3%ADcias');
    expect(news).toHaveLength(2);

    const search = await catalogItems('?search=Canal');
    expect(search).toHaveLength(3);

    const movie = await catalogItems('?category=movie');
    expect(movie).toHaveLength(1);
    expect(movie[0]?.title).toBe('Filme A');
  });

  it('GET /catalog pagina com offset/limit explícitos', async () => {
    const res = await get('/api/v1/catalog?limit=2&offset=2');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: MediaItem[]; total: number; offset: number; limit: number };
    expect(body.items).toHaveLength(2);
    expect(body.offset).toBe(2);
    expect(body.limit).toBe(2);
    expect(body.total).toBe(5);
  });

  it('GET /catalog valida parâmetros (400)', async () => {
    await expectError(await get('/api/v1/catalog?limit=0'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog?limit=501'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog?offset=-1'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog?category=bogus'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog?profile=bogus'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog?favoritesOnly=maybe'), 'bad_request', 400);
  });

  it('GET /catalog/groups agrega por grupo com contagem', async () => {
    const res = await get('/api/v1/catalog/groups');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { name: string; category: string; count: number }[];
    };
    const noticias = body.items.find((group) => group.name === 'Notícias');
    expect(noticias).toMatchObject({ category: 'live', count: 2 });

    const liveOnly = await get('/api/v1/catalog/groups?category=live');
    const liveBody = (await liveOnly.json()) as { items: { category: string }[] };
    expect(liveBody.items.every((group) => group.category === 'live')).toBe(true);
  });

  it('perfis BFF: desktop traz headers/seriesMeta; mobile/tv são enxutos', async () => {
    const desktop = await catalogItems('?category=live');
    const withHeaders = desktop.find((item) => item.tvgId === 'c1');
    expect(withHeaders?.headers).toMatchObject({ userAgent: 'UA/1', referrer: 'http://ref.example' });

    const desktopSeries = await catalogItems('?category=series');
    expect(desktopSeries[0]?.seriesMeta).toMatchObject({ seriesName: 'Serie B', season: 1, episode: 1 });

    for (const profile of ['mobile', 'tv']) {
      const slim = await catalogItems(`?profile=${profile}`);
      for (const item of slim) {
        expect(item.headers).toBeUndefined();
        expect(item.seriesMeta).toBeUndefined();
        expect(item.id).toBeTruthy();
        expect(item.streamUrl).toBeTruthy();
      }
      const slimSeries = await catalogItems(`?profile=${profile}&category=series`);
      expect(slimSeries[0]?.seriesMeta).toBeUndefined();
    }
  });

  it('POST /catalog/:id/favorite alterna e reflete em favoritesOnly', async () => {
    const items = await catalogItems();
    const target = items[0]!;
    const on = await get(`/api/v1/catalog/${target.id}/favorite`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true }),
    });
    expect(on.status).toBe(200);
    expect(((await on.json()) as MediaItem).isFavorite).toBe(true);

    const favorites = await catalogItems('?favoritesOnly=true');
    expect(favorites.map((item) => item.id)).toContain(target.id);

    const off = await get(`/api/v1/catalog/${target.id}/favorite`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: false }),
    });
    expect(((await off.json()) as MediaItem).isFavorite).toBe(false);

    await expectError(
      await get('/api/v1/catalog/nao-existe/favorite', {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: true }),
      }),
      'not_found',
      404,
    );
    await expectError(
      await get(`/api/v1/catalog/${target.id}/favorite`, {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite: 'sim' }),
      }),
      'bad_request',
      400,
    );
  });

  it('PUT /history/:id grava último assistido e posição', async () => {
    const items = await catalogItems();
    const target = items[1]!;
    const res = await get(`/api/v1/history/${target.id}`, {
      method: 'PUT',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastWatchedAt: '2026-12-30T12:00:00Z', lastPositionSec: 120 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: target.id,
      lastWatchedAt: '2026-12-30T12:00:00Z',
      lastPositionSec: 120,
    });

    const recent = await catalogItems('?recentOnly=true');
    expect(recent[0]?.id).toBe(target.id);
    expect(recent[0]?.lastPositionSec).toBe(120);

    await expectError(
      await get(`/api/v1/history/${target.id}`, {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lastWatchedAt: 'ontem' }),
      }),
      'bad_request',
      400,
    );
    await expectError(
      await get(`/api/v1/history/${target.id}`, {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lastWatchedAt: '2026-12-30T12:00:00Z', lastPositionSec: -5 }),
      }),
      'bad_request',
      400,
    );
    await expectError(
      await get('/api/v1/history/nao-existe', {
        method: 'PUT',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lastWatchedAt: '2026-12-30T12:00:00Z' }),
      }),
      'not_found',
      404,
    );
  });

  it('GET /stream/:id devolve link Direct Play com headers', async () => {
    const items = await catalogItems('?category=live');
    const target = items.find((item) => item.tvgId === 'c1')!;
    const res = await get(`/api/v1/stream/${target.id}`);
    expect(res.status).toBe(200);
    const link = (await res.json()) as {
      id: string;
      url: string;
      mode: string;
      headers?: { userAgent?: string; referrer?: string };
    };
    expect(link).toMatchObject({ id: target.id, url: 'http://stream.local/live1', mode: 'direct' });
    expect(link.headers).toMatchObject({ userAgent: 'UA/1', referrer: 'http://ref.example' });

    await expectError(await get(`/api/v1/stream/${target.id}?mode=proxy`), 'bad_request', 400);
    await expectError(await get('/api/v1/stream/nao-existe'), 'not_found', 404);
  });

  it('POST /sources/:id/sync cria job 202 e conclui com progresso', async () => {
    const remote = playlists.addSource({
      kind: 'url',
      name: 'Remota',
      location: 'http://example.com/remote.m3u',
    });
    const res = await get(`/api/v1/sources/${remote.id}/sync`, { method: 'POST' });
    expect(res.status).toBe(202);
    const job = (await res.json()) as SyncJobView;
    expect(job.state).toBe('queued');
    expect(job.sourceId).toBe(remote.id);

    const done = await waitForJob(job.id);
    expect(done.state).toBe('done');
    expect(done.itemCount).toBe(5);
    expect(done.progress).toBe(1);
  });

  it('sync concorrente na mesma fonte responde 429', async () => {
    const remote = playlists.addSource({
      kind: 'url',
      name: 'Lenta',
      location: 'http://example.com/slow.m3u',
    });
    openerDelayMs = 150;
    const first = await get(`/api/v1/sources/${remote.id}/sync`, { method: 'POST' });
    expect(first.status).toBe(202);
    const second = await get(`/api/v1/sources/${remote.id}/sync`, { method: 'POST' });
    await expectError(second, 'rate_limited', 429);
    await waitForJob(((await first.json()) as SyncJobView).id);
    openerDelayMs = 0;
  });

  it('sync de fonte inexistente → 404; job desconhecido → 404', async () => {
    await expectError(await get('/api/v1/sources/nao-existe/sync', { method: 'POST' }), 'not_found', 404);
    await expectError(await get('/api/v1/jobs/nao-existe'), 'not_found', 404);
  });

  it('rotas desconhecidas respondem 404 JSON (shape Error)', async () => {
    await expectError(await get('/api/v1/nada'), 'not_found', 404);
    await expectError(await fetch(`${base}/nada`), 'not_found', 404);
  });

  it('corpo JSON malformado responde 400 bad_request', async () => {
    const res = await get('/api/v1/catalog/x/favorite', {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: '{',
    });
    await expectError(res, 'bad_request', 400);
  });

  it('fixture: itens persistidos no Store são encontrados por id', async () => {
    const items = await catalogItems('?category=movie');
    const found = store.findItemById(items[0]!.id);
    expect(found?.title).toBe('Filme A');
    expect(found?.sourceId).toBe(localSourceId);
  });
});

describe('fronteira de URLs (ADR-004 §2): file:// e caminhos absolutos nunca saem pela LAN', () => {
  beforeAll(async () => {
    writeFileSync(join(dir, 'local-paths.m3u'), LOCAL_PATHS_M3U, 'utf8');
    const source = playlists.addSource({
      kind: 'file',
      name: 'Locais',
      location: join(dir, 'local-paths.m3u'),
    });
    await playlists.syncSource(source.id);
  });

  it('/stream/:id responde 404 para file:// e caminhos absolutos; http continua 200', async () => {
    const items = await catalogItems('?groupTitle=Locais');
    expect(items).toHaveLength(5);
    const byTitle = new Map(items.map((item) => [item.title, item]));

    for (const title of ['Arquivo Local', 'Caminho Windows', 'Caminho UNC', 'Caminho POSIX']) {
      const item = byTitle.get(title)!;
      // Catálogo redige a URL não-streamável (nunca o valor cru).
      expect(item.streamUrl).toBe('');
      await expectError(await get(`/api/v1/stream/${item.id}`), 'not_found', 404);
    }

    const ok = byTitle.get('HTTP Ok')!;
    expect(ok.streamUrl).toBe('http://stream.local/ok');
    const res = await get(`/api/v1/stream/${ok.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toBe('http://stream.local/ok');
  });

  it('catálogo não vaza file:// nem caminhos absolutos (streamUrl nem tvgLogo) em nenhum perfil', async () => {
    for (const profile of ['desktop', 'mobile', 'tv']) {
      const res = await get(`/api/v1/catalog?groupTitle=Locais&profile=${profile}`);
      expect(res.status).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as { items: MediaItem[] };
      expect(body.items).toHaveLength(5);
      for (const item of body.items) {
        expect(item.streamUrl === '' || /^https?:\/\//i.test(item.streamUrl)).toBe(true);
        // tvgLogo: redigido para '' ou http(s) — nunca valor cru de disco.
        expect(item.tvgLogo === '' || /^https?:\/\//i.test(item.tvgLogo ?? '')).toBe(true);
      }
      // O valor cru nunca aparece em nenhum campo da resposta.
      expect(text).not.toContain('file:///');
      expect(text).not.toContain('C:\\');
      expect(text).not.toContain('\\\\servidor');
      expect(text).not.toContain('/media/');
      expect(text).not.toContain('Users/joe');
    }
  });

  it('POST /catalog/:id/favorite também redige tvgLogo não-streamável', async () => {
    const items = await catalogItems('?groupTitle=Locais');
    const target = items.find((item) => item.title === 'Arquivo Local')!;
    const res = await get(`/api/v1/catalog/${target.id}/favorite`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as MediaItem;
    expect(body.streamUrl).toBe('');
    expect(body.tvgLogo).toBe('');
    // desfaz o favorito para não interferir em outros testes
    await get(`/api/v1/catalog/${target.id}/favorite`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ favorite: false }),
    });
  });
});

describe('nitpicks da review do M6-GW-BE (rodada 1)', () => {
  it('#2: ?profile= inválido é 400 em /sources, /catalog/groups e /stream/:id', async () => {
    await expectError(await get('/api/v1/sources?profile=bogus'), 'bad_request', 400);
    await expectError(await get('/api/v1/catalog/groups?profile=bogus'), 'bad_request', 400);
    const items = await catalogItems('?category=live');
    const target = items[0]!;
    await expectError(
      await get(`/api/v1/stream/${target.id}?profile=bogus`),
      'bad_request',
      400,
    );
    // Profiles válidos seguem funcionando nas mesmas rotas.
    expect((await get('/api/v1/sources?profile=desktop')).status).toBe(200);
    expect((await get('/api/v1/catalog/groups?profile=tv')).status).toBe(200);
    expect((await get(`/api/v1/stream/${target.id}?profile=tv`)).status).toBe(200);
  });

  it('#3: esquema Bearer é case-insensitive', async () => {
    for (const scheme of ['bearer', 'BEARER', 'BeArEr']) {
      const res = await fetch(`${base}/api/v1/info`, {
        headers: { Authorization: `${scheme} ${TOKEN}` },
      });
      expect(res.status).toBe(200);
    }
    // Esquema errado continua 401.
    await expectError(
      await fetch(`${base}/api/v1/info`, { headers: { Authorization: `Basic ${TOKEN}` } }),
      'unauthorized',
      401,
    );
  });

  it('#5: offset acima do total do catálogo é 400; offset no limite é página vazia', async () => {
    // Total descoberto dinamicamente: outros describes sincronizam fontes
    // extras, então o filtro fixo não pode assumir um total absoluto.
    const movies = await catalogItems('?category=movie');
    const total = movies.length;
    expect(total).toBeGreaterThan(0);
    await expectError(
      await get(`/api/v1/catalog?category=movie&offset=${total + 1}`),
      'bad_request',
      400,
    );
    // offset == total é pedido válido (página vazia), não erro.
    const res = await get(`/api/v1/catalog?category=movie&offset=${total}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: MediaItem[]; total: number; offset: number };
    expect(body.items).toHaveLength(0);
    expect(body.total).toBe(total);
    expect(body.offset).toBe(total);
  });

  it('#6: POST favorite é idempotente por estado (repetições convergem)', async () => {
    const items = await catalogItems('?category=movie');
    const target = items[0]!;
    const post = (favorite: boolean) =>
      get(`/api/v1/catalog/${target.id}/favorite`, {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ favorite }),
      });
    const first = await post(true);
    expect(first.status).toBe(200);
    expect(((await first.json()) as MediaItem).isFavorite).toBe(true);
    // Repetir o mesmo POST não desliga: o estado converge para true.
    const second = await post(true);
    expect(((await second.json()) as MediaItem).isFavorite).toBe(true);
    const favorites = await catalogItems('?favoritesOnly=true');
    expect(favorites.map((item) => item.id)).toContain(target.id);
    // Desligar também é idempotente.
    const off1 = await post(false);
    expect(((await off1.json()) as MediaItem).isFavorite).toBe(false);
    const off2 = await post(false);
    expect(((await off2.json()) as MediaItem).isFavorite).toBe(false);
    const after = await catalogItems('?favoritesOnly=true');
    expect(after.map((item) => item.id)).not.toContain(target.id);
  });
});

describe('sanitização LAN: location e mensagens (ADR-004 §2)', () => {
  it('GET /sources redige location de fontes file e nunca vaza o caminho do disco', async () => {
    const res = await get('/api/v1/sources');
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { items: PlaylistSource[] };
    const local = body.items.find((source) => source.name === 'Local');
    const locais = body.items.find((source) => source.name === 'Locais');
    expect(local?.location).toBe('');
    expect(locais?.location).toBe('');
    // O caminho cru (e seu basename) nunca aparece na resposta.
    expect(text).not.toContain(dir);
    expect(text).not.toContain(dir.replace(/\\/g, '\\\\'));
    expect(text).not.toContain('lib.m3u');
    expect(text).not.toContain('local-paths.m3u');
  });

  it('GET /sources remove credenciais user:pass@ de URLs http(s)', async () => {
    const source = playlists.addSource({
      kind: 'url',
      name: 'Com credenciais',
      location: 'http://user:pass@example.com/cred.m3u',
    });
    const res = await get('/api/v1/sources');
    const body = (await res.json()) as { items: PlaylistSource[] };
    const found = body.items.find((item) => item.id === source.id);
    expect(found?.location).toBe('http://example.com/cred.m3u');
  });

  it('job.error e lastError são sanitizados (caminhos → [caminho], credenciais removidas)', async () => {
    openerFailLocation = 'boom.example';
    const source = playlists.addSource({
      kind: 'url',
      name: 'Boom',
      location: 'http://user:secret@boom.example/x.m3u',
    });
    let job: SyncJobView;
    try {
      const res = await get(`/api/v1/sources/${source.id}/sync`, { method: 'POST' });
      expect(res.status).toBe(202);
      job = await waitForJob(((await res.json()) as SyncJobView).id);
    } finally {
      openerFailLocation = null;
    }

    expect(job.state).toBe('error');
    expect(job.error).toContain('[caminho]');
    expect(job.error).toContain('http://boom.example/x.m3u');
    expect(job.error).not.toContain('user:secret');
    expect(job.error).not.toContain('C:\\dados');

    const sources = (await (await get('/api/v1/sources')).json()) as { items: PlaylistSource[] };
    const lastError = sources.items.find((item) => item.id === source.id)?.lastError;
    expect(lastError).toContain('[caminho]');
    expect(lastError).not.toContain('user:secret');
    expect(lastError).not.toContain('C:\\dados');
  });

  it('B1: caminho da fonte com espaço é redigido por inteiro (substituição literal)', async () => {
    const spaced = join(dir, 'minhas listas', 'canais boom.m3u');
    const source = playlists.addSource({ kind: 'file', name: 'Com espaço', location: spaced });
    const res = await get(`/api/v1/sources/${source.id}/sync`, { method: 'POST' });
    expect(res.status).toBe(202);
    const job = await waitForJob(((await res.json()) as SyncJobView).id);

    expect(job.state).toBe('error');
    expect(job.error).toBe('Falha ao ler arquivo local: [caminho]');
    expect(job.error).not.toContain('minhas listas');
    expect(job.error).not.toContain('canais boom');

    const sources = (await (await get('/api/v1/sources')).json()) as { items: PlaylistSource[] };
    const lastError = sources.items.find((item) => item.id === source.id)?.lastError;
    expect(lastError).toBe('Falha ao ler arquivo local: [caminho]');
  });

  it('B1: erro Node entre aspas (open \'C:\\…\\a b.m3u\') é redigido por inteiro', async () => {
    const source = playlists.addSource({
      kind: 'url',
      name: 'Eaccas',
      location: 'http://example.com/eacces.m3u',
    });
    openerThrowMessage = "EACCES: permission denied, open 'C:\\Users\\Joao Pedro\\Listas\\a b.m3u'";
    let job: SyncJobView;
    try {
      const res = await get(`/api/v1/sources/${source.id}/sync`, { method: 'POST' });
      expect(res.status).toBe(202);
      job = await waitForJob(((await res.json()) as SyncJobView).id);
    } finally {
      openerThrowMessage = null;
    }

    expect(job.state).toBe('error');
    expect(job.error).toBe("EACCES: permission denied, open '[caminho]'");
    expect(job.error).not.toContain('Joao Pedro');
    expect(job.error).not.toContain('a b.m3u');
  });
});
