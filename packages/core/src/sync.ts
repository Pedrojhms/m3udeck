import { createReadStream, createWriteStream, rmSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import type { MediaItem, PlaylistSource, PlaylistSyncProgress, SyncPlaylistResult } from '@m3udeck/contracts';
import { classifyEntry } from './parser/classify.js';
import type { ParsedEntry, StreamParseStats } from './parser/m3u.js';
import { iterateExtendedM3u } from './parser/m3u.js';
import { makeItemId } from './ids.js';
import { Store } from './store.js';

/** Timeout POR CHUNK de download remoto (não global): cada chunk reinicia o timer. */
const CHUNK_TIMEOUT_MS = 30_000;
/** Tamanho do lote de inserção no SQLite (itens por transação). */
const INSERT_BATCH_SIZE = 5_000;
/**
 * Intervalo de emissão do progresso de parse: a cada N itens aceitos. Em
 * playlists de 300k+ isso mantém o IPC em centenas de eventos (não um por
 * linha); o valor final é sempre emitido ao término do parse.
 */
const PARSE_PROGRESS_INTERVAL = 1_000;

export interface SyncOptions {
  /**
   * Progresso opcional do sync, emitido em fases: `download` (receivedBytes /
   * totalBytes por chunk), `parse` (parsedCount incremental) e `persist`
   * (uma vez, ao entrar na fase de gravação final).
   */
  onProgress?: (progress: PlaylistSyncProgress) => void;
}

function validateRemoteLocation(location: string): void {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    throw new Error(`URL remota inválida: ${location}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Esquema não suportado para playlist remota: ${url.protocol}`);
  }
}

/**
 * Corpo remoto em streaming devolvido pelo opener injetado. `totalBytes` é o
 * total declarado quando conhecido (Content-Length sem compressão); sob
 * compressão/indeterminação fica `undefined` (barra indeterminada no renderer).
 */
export interface RemoteStream {
  body: AsyncIterable<Uint8Array>;
  totalBytes: number | undefined;
}

/**
 * Abertura de fontes remotas — injeção de dependência exigida pelo ADR-004 §1:
 * o Core não conhece rede nem HTTP, só domínio e persistência. O Desktop
 * (apps/backend) injeta a implementação baseada em `fetch`; testes e o futuro
 * modo headless injetam stubs.
 */
export interface RemoteStreamOpener {
  /**
   * O opener DEVE respeitar o `signal`: o Core o aborta no timeout POR chunk
   * (cada chunk reinicia o timer). Ignorá-lo desliga o timeout.
   */
  openRemoteStream(location: string, signal: AbortSignal): Promise<RemoteStream>;
}

/**
 * Sincronização de fontes: download remoto via opener injetado em streaming
 * para arquivo temporário (timeout por chunk, progresso opcional) ou leitura
 * local em streaming, parse assíncrono por linhas, classificação e inserção
 * em lotes no SQLite — nada de `fetch().text()`/`readFileSync` do arquivo
 * inteiro (playlists de 300+ MB estourariam a string do V8 e a heap).
 */
export class SyncService {
  constructor(
    private readonly store: Store,
    private readonly remote?: RemoteStreamOpener,
  ) {}

  /**
   * Lock por fonte (nitpick #9): syncs concorrentes da MESMA fonte são
   * serializados — o segundo chamada espera o primeiro terminar antes de
   * começar. Sem isso, o sync disparado pela UI do Desktop paralelizava com o
   * do gateway para a mesma fonte (dois downloads/parse/replace simultâneos do
   * mesmo source.id). Fontes diferentes continuam paralelas.
   */
  private readonly sourceLocks = new Map<string, Promise<unknown>>();

  async syncSource(source: PlaylistSource, options: SyncOptions = {}): Promise<SyncPlaylistResult> {
    const previous = this.sourceLocks.get(source.id);
    const current = (previous !== undefined ? previous.catch(() => undefined) : Promise.resolve())
      .then(() => this.syncSourceNow(source, options));
    this.sourceLocks.set(source.id, current);
    try {
      return await current;
    } finally {
      if (this.sourceLocks.get(source.id) === current) {
        this.sourceLocks.delete(source.id);
      }
    }
  }

  private async syncSourceNow(source: PlaylistSource, options: SyncOptions): Promise<SyncPlaylistResult> {
    const startedAt = Date.now();
    try {
      let tempFile: string | null = null;
      let stream: Readable;
      if (source.kind === 'url') {
        // A checagem do opener injetado fica em downloadToTempFile — único
        // ponto de uso; duplicá-la aqui só desincronizava as duas mensagens.
        tempFile = await this.downloadToTempFile(source, options);
        stream = createReadStream(tempFile, { encoding: 'utf8' });
      } else {
        if (source.location.startsWith('-')) {
          throw new Error(`Caminho local inválido: ${source.location}`);
        }
        stream = createReadStream(source.location, { encoding: 'utf8' });
      }

      const favorites = this.store.loadFavorites();
      const history = this.store.loadHistory();

      // Deduplicação estável por ID determinístico (ADR-002 §2): entradas repetidas
      // no mesmo M3U não geram itens duplicados nem contaminam parsedCount/itemCount.
      const seenIds = new Set<string>();
      let duplicatesCount = 0;
      let warningsCount = 0;
      let itemCount = 0;
      let lastParseEmitted = 0;

      this.store.beginSourceReplace(source.id);
      let batch: MediaItem[] = [];
      const gen = iterateExtendedM3u(stream, {
        allowLocalPaths: source.kind === 'file',
      });
      try {
        let stats: StreamParseStats | undefined;
        for (;;) {
          let next: IteratorResult<ParsedEntry, StreamParseStats>;
          try {
            next = await gen.next();
          } catch (error) {
            // Falha de I/O do stream local (ex.: arquivo inexistente): mensagem clara.
            if (source.kind === 'file' && isNodeError(error, 'ENOENT')) {
              throw new Error(`Falha ao ler arquivo local: ${source.location}`, { cause: error });
            }
            throw error;
          }
          if (next.done === true) {
            stats = next.value;
            break;
          }
          const entry: ParsedEntry = next.value;
          const id = makeItemId(source.id, entry.streamUrl, entry.title);
          if (seenIds.has(id)) {
            duplicatesCount += 1;
            continue;
          }
          seenIds.add(id);
          const classification = classifyEntry(entry, source.categoryHint);
          const historyRecord = history[id];
          const item: MediaItem = {
            id,
            sourceId: source.id,
            title: entry.title,
            streamUrl: entry.streamUrl,
            category: classification.category,
            groupTitle: entry.groupTitle,
            isFavorite: favorites.has(id),
          };
          if (entry.tvgId !== undefined) item.tvgId = entry.tvgId;
          if (entry.tvgName !== undefined) item.tvgName = entry.tvgName;
          if (entry.tvgLogo !== undefined) item.tvgLogo = entry.tvgLogo;
          if (entry.headers !== undefined) item.headers = entry.headers;
          if (classification.seriesMeta !== undefined) item.seriesMeta = classification.seriesMeta;
          if (historyRecord !== undefined) {
            item.lastWatchedAt = historyRecord.lastWatchedAt;
            if (historyRecord.lastPositionSec !== undefined) {
              item.lastPositionSec = historyRecord.lastPositionSec;
            }
          }
          batch.push(item);
          itemCount += 1;
          if (itemCount % PARSE_PROGRESS_INTERVAL === 0) {
            lastParseEmitted = itemCount;
            options.onProgress?.({
              sourceId: source.id,
              phase: 'parse',
              parsedCount: itemCount,
            });
          }
          if (batch.length >= INSERT_BATCH_SIZE) {
            this.store.insertItemsBatch(source.id, batch);
            batch = [];
          }
        }
        warningsCount = stats?.warningsCount ?? 0;
        // Progresso final do parse (valor exato) e entrada na fase de
        // persistência. O final é suprimido quando o último item aceito já
        // caiu num múltiplo do intervalo — senão o evento duplicaria no
        // múltiplo exato. Playlist vazia emite o parse 0 (comportamento
        // anterior preservado).
        if (itemCount === 0 || lastParseEmitted !== itemCount) {
          options.onProgress?.({ sourceId: source.id, phase: 'parse', parsedCount: itemCount });
        }
        options.onProgress?.({ sourceId: source.id, phase: 'persist' });
        if (batch.length > 0) {
          this.store.insertItemsBatch(source.id, batch);
        }
      } finally {
        await gen.return({ warningsCount: 0 }).catch(() => undefined);
        if (tempFile !== null) {
          rmSync(tempFile, { force: true });
        }
      }

      const syncedAt = new Date().toISOString();
      this.patchSourceFields(source.id, {
        lastSyncedAt: syncedAt,
        itemCount,
        lastError: null,
      });
      source.lastSyncedAt = syncedAt;
      source.itemCount = itemCount;
      source.lastError = null;

      return {
        source,
        parsedCount: itemCount,
        warningsCount: warningsCount + duplicatesCount,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.patchSourceFields(source.id, { lastError: message });
      source.lastError = message;
      throw error;
    }
  }

  /**
   * Aplica apenas os campos de sync sobre o registro persistido (recarregado do
   * store), preservando edições concorrentes de `updateSource` (nome, categoria,
   * enabled, autoRefresh) feitas durante um download remoto longo.
   */
  private patchSourceFields(
    sourceId: string,
    fields: Partial<PlaylistSource>,
  ): void {
    const sources = this.store.loadSources();
    const index = sources.findIndex((s) => s.id === sourceId);
    if (index < 0) return;
    const persisted = sources[index]!;
    if (fields.lastSyncedAt !== undefined) persisted.lastSyncedAt = fields.lastSyncedAt;
    if (fields.itemCount !== undefined) persisted.itemCount = fields.itemCount;
    if (fields.lastError !== undefined) persisted.lastError = fields.lastError;
    sources[index] = persisted;
    this.store.saveSources(sources);
  }

  /**
   * Download remoto em streaming para arquivo temporário: o opener injetado
   * abre a localização e devolve o corpo como AsyncIterable; o Core escreve os
   * chunks em arquivo temporário com timeout POR chunk (cada chunk reinicia o
   * timer via AbortSignal) e progresso opcional por chunk
   * (receivedBytes/totalBytes). Devolve o caminho do arquivo baixado.
   */
  private async downloadToTempFile(
    source: PlaylistSource,
    options: SyncOptions,
  ): Promise<string> {
    const location = source.location;
    validateRemoteLocation(location);
    const remote = this.remote;
    if (remote === undefined) {
      throw new Error(
        'Fonte remota requer um RemoteStreamOpener injetado no SyncService (ADR-004 §1)',
      );
    }
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const armChunkTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), CHUNK_TIMEOUT_MS);
    };
    armChunkTimer();

    const tempFile = path.join(
      this.store.dir,
      `download.${process.pid}.${Date.now()}.tmp`,
    );
    let receivedBytes = 0;
    try {
      const { body, totalBytes } = await remote.openRemoteStream(
        location,
        controller.signal,
      );
      const out = createWriteStream(tempFile);
      try {
        for await (const chunk of body) {
          receivedBytes += chunk.byteLength;
          options.onProgress?.({
            sourceId: source.id,
            phase: 'download',
            receivedBytes,
            totalBytes,
          });
          armChunkTimer();
          if (!out.write(chunk)) await once(out, 'drain');
        }
        out.end();
        await once(out, 'finish');
      } catch (error) {
        out.destroy();
        throw this.wrapChunkTimeout(error, location);
      }
      return tempFile;
    } catch (error) {
      throw this.wrapChunkTimeout(error, location);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private wrapChunkTimeout(error: unknown, location: string): Error {
    if (isAbortError(error)) {
      return new Error(
        `Timeout de ${CHUNK_TIMEOUT_MS}ms aguardando dados de ${location}`,
        { cause: error },
      );
    }
    return error instanceof Error ? error : new Error(String(error));
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || /abort/i.test(error.message))
  );
}

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}