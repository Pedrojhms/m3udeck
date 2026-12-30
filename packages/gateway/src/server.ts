import { createServer } from 'node:http';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type {
  MediaCategory,
  MediaItem,
  PlaylistSource,
  StreamHttpHeaders,
} from '@m3udeck/contracts';
import type { CatalogService, PlaylistService, Store } from '@m3udeck/core';
import { GatewayError, sendError } from './errors.js';
import { requireBearerToken } from './auth.js';
import {
  GATEWAY_PROFILES,
  parseProfile,
  projectItem,
  type GatewayProfile,
} from './profiles.js';
import { isStreamableUrl, redactStreamUrl } from './urls.js';
import { redactLocation, redactMessage } from './redact.js';
import { jobView, SyncJobManager, type SyncJob } from './jobs.js';

/** Dependências injetadas no gateway (mesmo core do Desktop, sem Electron). */
export interface GatewayDeps {
  playlists: PlaylistService;
  catalog: CatalogService;
  store: Store;
  /** Token Bearer local (obrigatório; nunca é logado). */
  token: string;
  /** Porta desejada (0 = efêmera, para testes). */
  port: number;
  /** Endereço de bind (default `0.0.0.0` — bind consciente de LAN/firewall). */
  host?: string;
  /** Versão do app exibida em GET /api/v1/info. */
  version: string;
}

/** Servidor gateway: factory + ciclo de vida de listen/close. */
export interface GatewayServer {
  /** Sobe o servidor e resolve a porta efetiva (0 → efêmera). */
  listen(port?: number): Promise<number>;
  /** Encerra o servidor, fechando conexões ativas. */
  close(): Promise<void>;
  readonly app: Express;
}

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<void>;

/** Envolve handler async e encaminha rejeições ao handler de erro do Express. */
function ah(fn: AsyncHandler): RequestHandler {
  return (req, res, next) => {
    void fn(req, res, next).catch(next);
  };
}

const CATEGORIES: readonly string[] = ['live', 'movie', 'series'];

/**
 * Projeção BFF de um item de catálogo: URLs não-streamáveis (file://,
 * caminhos absolutos Windows/UNC/POSIX — fontes kind 'file' com
 * allowLocalPaths no core) são redigidas para string vazia; apenas
 * http:/https: sobrevivem à fronteira da LAN (ADR-004 §2). Vale para
 * streamUrl e tvgLogo — o parser aceita qualquer valor de tvg-logo
 * para qualquer tipo de fonte, então um logo file:// ou caminho
 * absoluto vazaria nome de usuário e estrutura de disco pela LAN.
 */
function projectCatalogItem(item: MediaItem, profile: GatewayProfile): MediaItem {
  const exposed: MediaItem = { ...item, streamUrl: redactStreamUrl(item.streamUrl) };
  if (item.tvgLogo !== undefined) exposed.tvgLogo = redactStreamUrl(item.tvgLogo);
  return projectItem(exposed, profile);
}

/**
 * Projeção BFF de uma fonte: `location` local (caminho absoluto Windows/
 * UNC/POSIX) vira string vazia e credenciais `user:pass@` saem de URLs
 * http(s); `lastError` passa por redação de caminhos/credenciais
 * (ADR-004 §2 — a LAN nunca vê o disco nem segredos da URL).
 */
function projectSource(source: PlaylistSource): PlaylistSource {
  const exposed: PlaylistSource = { ...source, location: redactLocation(source.location) };
  // O core interpola `source.location` cru nas mensagens — passar o caminho
  // conhecido garante a substituição literal por inteiro (review B1).
  if (source.lastError !== null) exposed.lastError = redactMessage(source.lastError, [source.location]);
  return exposed;
}

function parseCategory(value: string): MediaCategory {
  if ((CATEGORIES as readonly string[]).includes(value)) return value as MediaCategory;
  throw new GatewayError('bad_request', `Categoria inválida: ${value}. Use live|movie|series.`);
}

function queryString(req: Request, name: string): string | undefined {
  const value = req.query[name];
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === 'string') return value[0];
  throw new GatewayError('bad_request', `Parâmetro ${name} inválido.`);
}

function queryInt(
  req: Request,
  name: string,
  opts: { min: number; max?: number; defaultValue: number },
): number {
  const raw = queryString(req, name);
  if (raw === undefined || raw === '') return opts.defaultValue;
  if (!/^\d+$/.test(raw)) {
    throw new GatewayError('bad_request', `Parâmetro ${name} deve ser um inteiro >= ${opts.min}.`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < opts.min || (opts.max !== undefined && value > opts.max)) {
    throw new GatewayError(
      'bad_request',
      `Parâmetro ${name} fora do intervalo (${opts.min}${opts.max !== undefined ? `..${opts.max}` : '+'}).`,
    );
  }
  return value;
}

function queryBool(req: Request, name: string): boolean | undefined {
  const raw = queryString(req, name);
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new GatewayError('bad_request', `Parâmetro ${name} deve ser true|false.`);
}

/** date-time ISO-8601 aceito pelo contrato (schema MediaItem.lastWatchedAt). */
function isValidDateTime(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value)) {
    return false;
  }
  return !Number.isNaN(Date.parse(value));
}

/**
 * Cria o servidor gateway/BFF sobre os serviços do core. Todas as rotas
 * vivem em /api/v1 (exceto health, que é pública); autenticação Bearer é
 * obrigatória em todo o resto. Nenhum endpoint expõe leitura arbitrária de
 * disco ou file:// — só o catálogo, favoritos, histórico, sync e links de
 * stream.
 */
export function createGateway(deps: GatewayDeps): GatewayServer {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const jobs = new SyncJobManager();
  let actualPort = deps.port;

  function findSource(id: string): PlaylistSource | undefined {
    return deps.playlists.listSources().find((source) => source.id === id);
  }

  async function runSync(job: SyncJob, sourceId: string): Promise<void> {
    jobs.markRunning(job.id);
    // Caminho conhecido da fonte: mensagens do core o interpolam cru — a
    // substituição literal garante a redação inteira (review B1).
    const knownPath = findSource(sourceId)?.location ?? '';
    try {
      const result = await deps.playlists.syncSource(sourceId, {
        onProgress: (progress) => jobs.onProgress(job.id, progress),
      });
      jobs.markDone(job.id, result.parsedCount);
    } catch (error) {
      // Fronteira da LAN: mensagem sanitizada (caminhos/credenciais redigidos).
      jobs.markError(
        job.id,
        redactMessage(error instanceof Error ? error.message : String(error), [knownPath]),
      );
    }
  }

  const v1 = express.Router();

  // Health é pública (sem token) — contrato: GET /api/v1/health.
  v1.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Tudo abaixo exige Bearer token.
  v1.use(requireBearerToken(deps.token));

  v1.get(
    '/info',
    ah(async (req, res) => {
      const profile = parseProfile(queryString(req, 'profile'));
      res.json({
        version: deps.version,
        gateway: { port: actualPort, profile },
        capabilities: {
          profiles: [...GATEWAY_PROFILES],
          sync: true,
          favorite: true,
          history: true,
          stream: true,
        },
        status: 'ok',
      });
    }),
  );

  v1.get(
    '/sources',
    ah(async (req, res) => {
      // Nitpick #2: ?profile= validado em TODAS as rotas (antes só em
      // /info e /catalog) — inválido é 400 em qualquer uma.
      parseProfile(queryString(req, 'profile'));
      res.json({ items: deps.playlists.listSources().map(projectSource) });
    }),
  );

  v1.post(
    '/sources/:id/sync',
    ah(async (req, res) => {
      const id = req.params.id ?? '';
      const source = findSource(id);
      if (!source) {
        throw new GatewayError('not_found', `Fonte ${id} não encontrada.`);
      }
      if (jobs.runningFor(source.id)) {
        throw new GatewayError('rate_limited', 'Sync já em execução para esta fonte.');
      }
      const job = jobs.create(source.id, source.itemCount);
      res.status(202).json(jobView(job));
      void runSync(job, source.id);
    }),
  );

  v1.get(
    '/jobs/:id',
    ah(async (req, res) => {
      const job = jobs.get(req.params.id ?? '');
      if (!job) {
        throw new GatewayError('not_found', `Job ${req.params.id ?? ''} não encontrado.`);
      }
      res.json(jobView(job));
    }),
  );

  v1.get(
    '/catalog',
    ah(async (req, res) => {
      const profile = parseProfile(queryString(req, 'profile'));
      const categoryRaw = queryString(req, 'category');
      const category = categoryRaw === undefined ? undefined : parseCategory(categoryRaw);
      const offset = queryInt(req, 'offset', { min: 0, defaultValue: 0 });
      const limit = queryInt(req, 'limit', { min: 1, max: 500, defaultValue: 100 });
      const page = deps.catalog.query({
        category,
        sourceId: queryString(req, 'sourceId'),
        groupTitle: queryString(req, 'groupTitle'),
        search: queryString(req, 'search'),
        favoritesOnly: queryBool(req, 'favoritesOnly'),
        recentOnly: queryBool(req, 'recentOnly'),
        offset,
        limit,
      });
      // Nitpick #5: teto do offset coerente com a paginação — limit limita o
      // tamanho da página, offset não pode exceder o total do conjunto
      // filtrado (começar além do fim é pedido inválido, não página vazia).
      if (offset > page.total) {
        throw new GatewayError(
          'bad_request',
          `Offset ${offset} excede o total ${page.total} do catálogo.`,
        );
      }
      res.json({
        items: page.items.map((item) => projectCatalogItem(item, profile)),
        total: page.total,
        offset: page.offset,
        limit: page.limit,
      });
    }),
  );

  v1.get(
    '/catalog/groups',
    ah(async (req, res) => {
      parseProfile(queryString(req, 'profile')); // nitpick #2
      const categoryRaw = queryString(req, 'category');
      const category = categoryRaw === undefined ? undefined : parseCategory(categoryRaw);
      const groups = deps.catalog.listGroups(category, queryString(req, 'sourceId'));
      res.json({ items: groups });
    }),
  );

  v1.post(
    '/catalog/:id/favorite',
    ah(async (req, res) => {
      const profile = parseProfile(queryString(req, 'profile'));
      const body = req.body as { favorite?: unknown } | undefined;
      if (!body || typeof body !== 'object' || typeof body.favorite !== 'boolean') {
        throw new GatewayError('bad_request', 'Corpo inválido: esperado { "favorite": boolean }.');
      }
      const item = deps.store.findItemById(req.params.id ?? '');
      if (!item) {
        throw new GatewayError('not_found', `Item ${req.params.id ?? ''} não encontrado.`);
      }
      // Nitpick #6: idempotente por estado — setFavorite escreve o estado
      // desejado diretamente (dois toggles seguidos não são: um toggle
      // concorrente entre eles era perdido e o estado final divergia).
      deps.catalog.setFavorite(item.id, body.favorite);
      item.isFavorite = body.favorite;
      res.json(projectCatalogItem(item, profile));
    }),
  );

  v1.put(
    '/history/:id',
    ah(async (req, res) => {
      const body = req.body as { lastWatchedAt?: unknown; lastPositionSec?: unknown } | undefined;
      if (!body || typeof body !== 'object') {
        throw new GatewayError('bad_request', 'Corpo inválido: esperado { lastWatchedAt, lastPositionSec? }.');
      }
      const { lastWatchedAt, lastPositionSec } = body;
      if (typeof lastWatchedAt !== 'string' || !isValidDateTime(lastWatchedAt)) {
        throw new GatewayError('bad_request', 'lastWatchedAt obrigatório (date-time ISO-8601).');
      }
      if (
        lastPositionSec !== undefined &&
        (typeof lastPositionSec !== 'number' || !Number.isFinite(lastPositionSec) || lastPositionSec < 0)
      ) {
        throw new GatewayError('bad_request', 'lastPositionSec deve ser um número >= 0.');
      }
      const item = deps.store.findItemById(req.params.id ?? '');
      if (!item) {
        throw new GatewayError('not_found', `Item ${req.params.id ?? ''} não encontrado.`);
      }
      deps.store.recordWatch(item.id, lastWatchedAt, lastPositionSec);
      res.json(
        lastPositionSec === undefined
          ? { id: item.id, lastWatchedAt }
          : { id: item.id, lastWatchedAt, lastPositionSec },
      );
    }),
  );

  v1.get(
    '/stream/:id',
    ah(async (req, res) => {
      parseProfile(queryString(req, 'profile')); // nitpick #2
      const mode = queryString(req, 'mode');
      if (mode !== undefined && mode !== 'direct') {
        throw new GatewayError('bad_request', 'Mode inválido: somente direct está disponível no v1.');
      }
      const item = deps.store.findItemById(req.params.id ?? '');
      if (!item) {
        throw new GatewayError('not_found', `Item ${req.params.id ?? ''} não encontrado.`);
      }
      // Fronteira da LAN: só http:/https: são expostos (ADR-004 §2). file://,
      // caminhos absolutos Windows/UNC/POSIX respondem 404 — o item existe,
      // mas seu stream não é reproduzível por um cliente remoto.
      if (!isStreamableUrl(item.streamUrl)) {
        throw new GatewayError('not_found', `Item ${req.params.id ?? ''} não encontrado.`);
      }
      const link: { id: string; url: string; mode: 'direct'; headers?: StreamHttpHeaders } = {
        id: item.id,
        url: item.streamUrl,
        mode: 'direct',
      };
      if (item.headers) link.headers = item.headers;
      res.json(link);
    }),
  );

  app.use('/api/v1', v1);

  // 404 JSON para qualquer rota desconhecida (contrato: shape Error, nunca HTML).
  app.use((req, res) => {
    sendError(res, 'not_found', `Rota não encontrada: ${req.method} ${req.path}.`);
  });

  // Handler central de erros: GatewayError → contrato; corpo JSON malformado
  // ou grande demais → bad_request; resto → internal (sem vazar stack).
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof GatewayError) {
      sendError(res, error.code, error.message);
      return;
    }
    const err = error as { type?: string } | undefined;
    if (err?.type === 'entity.parse.failed' || error instanceof SyntaxError) {
      sendError(res, 'bad_request', 'Corpo JSON inválido.');
      return;
    }
    if (err?.type === 'entity.too.large') {
      sendError(res, 'bad_request', 'Corpo JSON grande demais (limite 1mb).');
      return;
    }
    sendError(res, 'internal', 'Erro interno do gateway.');
  });

  const server = createServer(app);

  async function listen(port?: number): Promise<number> {
    const target = port ?? deps.port;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('error', onError);
        reject(error);
      };
      server.once('error', onError);
      server.listen(target, deps.host ?? '0.0.0.0', () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    const address = server.address();
    actualPort = typeof address === 'object' && address !== null ? address.port : target;
    return actualPort;
  }

  async function close(): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return { app, listen, close };
}