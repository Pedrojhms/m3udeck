import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type {
  EngineDiagnostics,
  MediaCategory,
  MediaItem,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
  PlayerViewportBounds,
  SeekMode,
  StreamHttpHeaders,
} from '@m3udeck/contracts';
import { dialog } from 'electron';
import { discoverMpvBinary, probeMpvVersion, type BinarySource } from './mpv-discovery.js';
import { MpvIpcClient, type IpcClient, type IpcEvent } from './mpv-ipc.js';
import { buildHeaderArgs, sanitizeHttpHeaders, sanitizeStreamUrl } from './mpv-security.js';
import { defaultSpawn, type SpawnFn } from './spawn.js';
import type { Store } from '@m3udeck/core';
import type { ViewportHost } from './viewport-host.js';

export const MISSING_BINARY_MESSAGE = 'Binário do mpv não configurado';
export const INVALID_BINARY_MESSAGE = 'Binário mpv inválido: não respondeu a --version';
export const UNEXPECTED_EXIT_MESSAGE = 'Processo mpv terminou inesperadamente';
export const PIPE_CONNECT_ERROR_MESSAGE = 'Falha ao conectar ao pipe do mpv';
export const MEDIA_ERROR_MESSAGE = 'Erro ao reproduzir a mídia';

/** Tamanho do ring buffer de mensagens de log do mpv exposto em diagnósticos. */
export const LOG_RING_SIZE = 200;
/** Máximo de linhas sanitizadas em `PlayerState.errorDetails` (spec: ~10–15). */
export const ERROR_DETAILS_MAX_LINES = 15;
/**
 * Prefixos de subsistema do mpv cujos `[error]`/`[warn]` alimentam
 * `errorDetails` (ffmpeg/stream/demux/vd/vo). Sem match nenhum, qualquer
 * `[error]`/`[warn]` da tentativa entra como fallback — o diagnóstico nunca
 * pode vir vazio quando houve falha.
 */
const ERROR_DETAIL_PREFIXES: readonly string[] = ['ffmpeg', 'stream', 'demux', 'vd', 'vo'];
/** Tentativas máximas de reconexão para canais ao vivo (backoff 1/2/4 s). */
export const RECONNECT_MAX_ATTEMPTS = 3;
const DEFAULT_RECONNECT_BACKOFF_MS: readonly number[] = [1000, 2000, 4000];
/** User-Agent padrão quando o item não traz `#EXTVLCOPT` (UA do libavformat). */
export const DEFAULT_USER_AGENT = 'Lavf/60.16.100';
/** Logs mpv mais antigos que 7 dias são podados na construção do motor. */
const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Throttle padrão de emit das props de buffer (spec Marco 5 B: ~250–500 ms). */
const DEFAULT_BUFFER_THROTTLE_MS = 300;

/**
 * Opções lavf aplicadas via `set_property stream-lavf-o` antes de cada
 * `loadfile` em play() (bug 4) — a flag estática do spawn é só a linha de
 * base; por item a opção certa é esta:
 * - `live`: reconecta inclusive em EOF limpo (o servidor encerra o .ts após
 *   ~45 s; sem `reconnect_at_eof` o buffer seca e cai em end-file);
 * - VOD (`movie`/`series`): mesma string SEM `reconnect_at_eof=1` — em VOD
 *   o eof é fim real da mídia, não queda de transmissão.
 */
export const LIVE_STREAM_LAVF_O =
  'reconnect=1,reconnect_streamed=1,reconnect_at_eof=1,reconnect_on_network_error=1,reconnect_delay_max=4,analyzeduration=10000000';
export const VOD_STREAM_LAVF_O =
  'reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=4,analyzeduration=10000000';

/**
 * Args de resiliência validadas no mpv 0.42 bundled (probe t_abf1f2be):
 * probe maior contra TS ao vivo com PPS atrasado, timeout de rede, cache do
 * demuxer e reconexão lavf. `analyzeduration` só existe como opção lavf —
 * `--analyzeduration` puro derruba o spawn com "option not found".
 * Cache/pré-buffer do Marco 5 (A, probe t_411f6481 exit 0): cache com pausa
 * quando vazio (inclusive no início), 150 MiB à frente, 32 MiB atrás e
 * readahead de 60 s — substitui o `--demuxer-max-bytes=64MiB` antigo.
 */
const RESILIENT_ARGS: readonly string[] = [
  // `probesize` não é mais opção de topo no 0.42 dev ("option not found",
  // spawn morto com exit 1 e stderr vazio): a forma viva é a do demuxer lavf.
  '--demuxer-lavf-probesize=50000000',
  // bug 4: o mpv 0.42 bundled ativa --curl-enabled=yes por padrão e abre
  // streams HTTP via libcurl, IGNORANDO --stream-lavf-o=reconnect=... — o
  // servidor encerra o .ts com EOF limpo (~45 s), o libcurl não reconecta,
  // o buffer seca e cai em end-file ("Reconectando..." em loop). Desligado,
  // o HTTP passa pelo FFmpeg/lavf, que honra as opções de reconexão.
  '--curl-enabled=no',
  '--network-timeout=10',
  '--cache=yes',
  '--cache-pause=yes',
  '--cache-pause-initial=yes',
  '--cache-pause-wait=3',
  '--demuxer-max-bytes=150MiB',
  '--demuxer-max-back-bytes=32MiB',
  '--demuxer-readahead-secs=60',
  // follow-up t_5a821011: a linha de base do spawn é VOD_STREAM_LAVF_O (antes
  // divergia dela só por reconnect_on_network_error=1); o valor certo por
  // item é reaplicado via set_property antes de cada loadfile (play() e
  // attemptReconnect), então o respawn nunca fica sem reconexão lavf.
  `--stream-lavf-o=${VOD_STREAM_LAVF_O}`,
];

/**
 * Mascara URLs, credenciais, caminhos absolutos e tokens longos antes de
 * expor mensagens de log na UI (spec t_62906c2a: user:pass@, paths/tokens).
 */
export function sanitizeLogText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s'"]+/gi, '[url]')
    .replace(/\b[^\s:'"]+:[^\s:'"]+@[^\s:'"]+/g, '[cred]')
    // caminhos absolutos (Windows `C:\...`/`C:/...` e Unix `/...`); o
    // lookbehind evita mascarar prefixos de subsistema (`vo/gpu-next`,
    // `application/vnd…`) — só caminho de verdade (início/branco/`=`) casa
    .replace(/(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\/)[^\s'"|,;]{6,}/g, '[path]')
    // tokens longos (hex/base64 de CDN, assinaturas, chaves de API)
    .replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, '[token]');
}

/**
 * Motivo resumido (sem URL) derivado do ring de logs da tentativa atual.
 * Percorre de trás para frente (mensagem mais recente primeiro) e cobre:
 * DNS/host offline, conexão recusada/resetada, timeout, HTTP
 * 401/403/404/410/429/458/5xx, TLS/SSL, codec/formato não suportado,
 * arquivo vazio/incompleto (.aria2), fluxo corrompido e EOF. Só linhas
 * `[error]`/`[warn]` são consideradas (alinhado a errorDetails — número
 * solto em linha `info`, ex. bitrate 512 kb/s, não vira falso positivo).
 * Sem match em nenhuma linha, usa o `file_error` do mpv (end-file reason
 * 'error') como fallback, sanitizado.
 */
export function summarizeLogReason(
  messages: readonly string[],
  fileError?: string | null,
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    // Motivo só de linhas [error]/[warn] (alinhado a errorDetails): número
    // solto em linha info (bitrate 512 kb/s) não vira falso positivo 5xx.
    if (!/^\[(?:error|warn)\]/i.test(message)) continue;
    if (/could not resolve hostname|\bdns\b/i.test(message)) {
      return 'Canal offline: o hostname do servidor não resolve';
    }
    if (/connection refused/i.test(message)) {
      return 'Conexão recusada pelo servidor do canal';
    }
    if (/connection reset/i.test(message)) {
      return 'Conexão reiniciada pelo servidor do canal';
    }
    if (/timed?\s?out/i.test(message)) {
      return 'Timeout de rede ao conectar no canal';
    }
    if (/\b401\b|unauthorized/i.test(message)) {
      return 'Autenticação recusada pelo servidor (401)';
    }
    if (/\b403\b|forbidden/i.test(message)) {
      return 'Acesso negado pelo servidor do canal (403)';
    }
    if (/\b404\b|not found/i.test(message)) {
      return 'Canal não encontrado no servidor (404)';
    }
    if (/\b410\b|\bgone\b/i.test(message)) {
      return 'Canal removido do servidor (410)';
    }
    if (/\b429\b|too many requests/i.test(message)) {
      return 'Muitas requisições ao servidor do canal (429)';
    }
    if (/\b458\b/i.test(message)) {
      return 'Servidor do canal limitou a conexão (458)';
    }
    if (/\b5\d{2}\b|internal server error|bad gateway|service unavailable/i.test(message)) {
      return 'Erro no servidor do canal (5xx)';
    }
    if (/\bssl\b|\btls\b|certificate|handshake/i.test(message)) {
      return 'Falha TLS/SSL na conexão com o canal';
    }
    if (/unsupported (codec|format|pixel|stream)|unknown (codec|file format)|decoder .*not found|failed to recognize file format/i.test(message)) {
      return 'Codec ou formato não suportado';
    }
    if (/\.aria2\b/i.test(message)) {
      return 'Arquivo vazio ou incompleto (download .aria2 não finalizado)';
    }
    if (/no frame|non-existing pps|corrupt/i.test(message)) {
      return 'Fluxo de vídeo corrompido ou incompleto';
    }
    if (/\beof\b|end of file/i.test(message)) {
      return 'O servidor encerrou a transmissão';
    }
  }
  const trimmed = typeof fileError === 'string' ? fileError.trim() : '';
  if (trimmed.length > 0) {
    return sanitizeLogText(trimmed);
  }
  return null;
}

/** Propriedades observadas via `observe_property` após o connect (B2). */
const OBSERVED_PROPERTIES = [
  'time-pos',
  'duration',
  'pause',
  'volume',
  'mute',
  'idle-active',
  'paused-for-cache',
  'seekable',
  // Marco 5 (B): estado de buffer do demuxer — percentual de pré-buffer/re-buffer
  // e segundos de mídia já carregada à frente da posição atual.
  'cache-buffering-state',
  'demuxer-cache-duration',
  // trilhas podem ser reveladas após o file-loaded (HLS) — observar direto
  // evita depender de um único get_property no carregamento (nitpick 10).
  'track-list',
] as const;

export type PlayerStateListener = (state: PlayerState) => void;

/**
 * Superfície do motor de reprodução (ADR-001): toda a lógica de playback vive
 * atrás desta interface, permitindo trocar o backend `mpv.exe` por
 * `libmpv-2.dll` no futuro sem impactar frontend nem contratos.
 */
export interface IPlayerEngine {
  getDiagnostics(): EngineDiagnostics;
  setBinaryPath(binaryPath: string | null): Promise<EngineDiagnostics>;
  pickBinaryPath(): Promise<string | null>;
  play(request: PlayMediaRequest): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  seek(positionSec: number, mode?: SeekMode): Promise<void>;
  setVolume(volume: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void>;
  setViewport(bounds: PlayerViewportBounds): Promise<void>;
  getState(): PlayerState;
  onChange(listener: PlayerStateListener): () => void;
  dispose(): Promise<void>;
}

export interface PlayerEngineDeps {
  store: Store;
  /** Diretórios raiz para `bin/mpv/mpv.exe` (resources do Electron empacotado). */
  resourcesDirs: string[];
  viewport: ViewportHost;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  connectPipe?: (pipeName: string) => IpcClient;
  pipeNamePrefix?: string;
  /** Diretório de logs do app: um `--log-file` por processo mpv. */
  logDir?: string | null;
  /** Backoff de reconexão ao vivo em ms (índice = tentativa - 1). */
  reconnectBackoffMs?: readonly number[];
  /**
   * Cache de shaders GPU (`--gpu-shader-cache-dir`): `<userData>/shader-cache`
   * em runtime; diretório isolado em testes. `null`/ausente ⇒ sem flags de
   * shader cache (Marco 5 C).
   */
  shaderCacheDir?: string | null;
  /**
   * Throttle de emit das props de buffer em ms (spec ~250–500; padrão 300).
   * Eventos de `cache-buffering-state`/`demuxer-cache-duration` atualizam o
   * estado imediatamente, mas o emit é agrupado por esta janela.
   */
  bufferThrottleMs?: number;
}

interface RunningProcess {
  child: ReturnType<SpawnFn>;
  client: IpcClient;
  pipeName: string;
}

interface MpvTrackEntry {
  id?: unknown;
  type?: unknown;
  title?: unknown;
  lang?: unknown;
  codec?: unknown;
  selected?: unknown;
  default?: unknown;
  forced?: unknown;
}

function mapTracks(raw: unknown): MediaTrack[] {
  if (!Array.isArray(raw)) return [];
  const tracks: MediaTrack[] = [];
  for (const entry of raw as MpvTrackEntry[]) {
    if (typeof entry['id'] !== 'number') continue;
    const type = entry['type'];
    if (type !== 'audio' && type !== 'sub') continue;
    tracks.push({
      id: entry['id'],
      type,
      title: typeof entry['title'] === 'string' ? entry['title'] : undefined,
      lang: typeof entry['lang'] === 'string' ? entry['lang'] : undefined,
      codec: typeof entry['codec'] === 'string' ? entry['codec'] : undefined,
      selected: entry['selected'] === true,
      isDefault: entry['default'] === true,
      forced: entry['forced'] === true,
    });
  }
  return tracks;
}

function headersEqual(a: StreamHttpHeaders | undefined, b: StreamHttpHeaders | undefined): boolean {
  return (a?.userAgent ?? null) === (b?.userAgent ?? null) && (a?.referrer ?? null) === (b?.referrer ?? null);
}

function validateViewport(bounds: PlayerViewportBounds): void {
  // Contrato (packages/contracts/src/ipc.ts): rejeita apenas valores não
  // finitos ou negativos — x/y negativos também são inválidos (nitpick 15).
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.x < 0 ||
    bounds.y < 0 ||
    bounds.width < 0 ||
    bounds.height < 0
  ) {
    throw new Error('Viewport inválido');
  }
}

/** Override do usuário exige caminho absoluto de unidade e extensão `.exe` (sem UNC). */
function validateBinaryPath(binaryPath: string): void {
  if (binaryPath.startsWith('\\\\')) {
    throw new Error('Caminho UNC não permitido para o binário do mpv');
  }
  if (!/^[A-Za-z]:[\\/]/.test(binaryPath)) {
    throw new Error('Caminho do binário do mpv deve ser absoluto');
  }
  if (!binaryPath.toLowerCase().endsWith('.exe')) {
    throw new Error('O binário do mpv deve ser um arquivo .exe');
  }
}

/**
 * Motor de reprodução nativo (Marco 2): `mpv.exe` como processo filho,
 * controlado por JSON IPC em Named Pipe e embutido na viewport dedicada via
 * `--wid=<HWND>` (ADR-001). Spawn sempre `shell: false`; URLs e headers
 * sanitizados; estado notificado via `onChange` (Main emite
 * `PLAYER_STATE_CHANGED`); histórico persistido no Store; encerramento limpo.
 */
export class MpvPlayerEngine implements IPlayerEngine {
  private readonly store: Store;
  private readonly resourcesDirs: string[];
  private readonly viewport: ViewportHost;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnFn: SpawnFn;
  private readonly connectPipe: (pipeName: string) => IpcClient;
  private readonly pipeNamePrefix: string;

  private readonly state: PlayerState;
  private readonly listeners = new Set<PlayerStateListener>();
  private binarySource: BinarySource | null = null;
  private binaryStatus: 'ready' | 'missing_binary' | 'invalid_binary' = 'missing_binary';
  private version: string | null = null;
  private configuredPath: string | null = null;
  /** Caminho configurado que não existe e foi ignorado em favor de bundled/PATH. */
  private configuredIgnored: string | null = null;
  private running: RunningProcess | null = null;
  private activeHeaders: StreamHttpHeaders | undefined = undefined;
  private mediaLoaded = false;
  private intentionalStop = false;
  private lastEmittedPositionFloor = 0;
  /**
   * Posição de retomada aguardando o evento `file-loaded` para um seek
   * diferido: usado quando o build de mpv rejeita as options do loadfile
   * posicional (fallback do B1 da revisão M3 rodada 1).
   */
  private pendingStartPositionSec: number | null = null;
  private pipeSeq = 0;
  private revision = 0;
  /** Serializa ensureProcess/killProcess para evitar processos órfãos em chamadas concorrentes. */
  private lifecycle: Promise<void> = Promise.resolve();
  private readonly logDir: string | null;
  private readonly reconnectBackoffMs: readonly number[];
  /** Ring buffer sanitizado de `log-message` do mpv (mais antiga primeiro). */
  private readonly logRing: string[] = [];
  /**
   * Ring da tentativa de play() atual: isolado por item para que erros de um
   * item anterior não contaminem o diagnóstico (errorDetails/summarizeLogReason)
   * do atual (spec t_62906c2a item 3). Resetado em play()/resetMediaState().
   */
  private attemptLogs: string[] = [];
  /** `file_error` do último end-file reason 'error' da tentativa atual. */
  private lastFileError = '';
  private currentLogFile: string | null = null;
  private currentCategory: MediaCategory = 'movie';
  private currentUrl = '';
  private currentHeaders: StreamHttpHeaders | undefined = undefined;
  private currentTitle: string | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly shaderCacheDir: string | null;
  private readonly bufferThrottleMs: number;
  /**
   * Pausa por cache independente de `mediaLoaded` (Marco 5): com
   * `--cache-pause-initial=yes` o mpv pode emitir `paused-for-cache=true`
   * ANTES do `file-loaded` (pré-buffer inicial). A UI nunca pode mostrar
   * "Reproduzindo" enquanto o cache enche.
   */
  private pausedForCache = false;
  /** Timer de emit com throttle (trailing edge) das props de buffer. */
  private bufferTimer: ReturnType<typeof setTimeout> | null = null;
  /** Há valor de buffer ainda não emitido (evita emit redundante no trailing). */
  private bufferEmitDirty = false;
  private lastBufferEmitAt = 0;

  constructor(deps: PlayerEngineDeps) {
    this.store = deps.store;
    this.resourcesDirs = deps.resourcesDirs;
    this.viewport = deps.viewport;
    this.env = deps.env ?? process.env;
    this.spawnFn = deps.spawn ?? defaultSpawn;
    this.connectPipe = deps.connectPipe ?? ((pipeName) => new MpvIpcClient(pipeName));
    this.pipeNamePrefix = deps.pipeNamePrefix ?? '\\\\.\\pipe\\iptv-player-mpv';
    this.logDir = deps.logDir ?? null;
    this.reconnectBackoffMs = deps.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
    this.shaderCacheDir = deps.shaderCacheDir ?? null;
    this.bufferThrottleMs = deps.bufferThrottleMs ?? DEFAULT_BUFFER_THROTTLE_MS;
    if (this.logDir !== null) this.pruneOldLogs();

    this.state = {
      status: 'missing_binary',
      currentItemId: null,
      currentTitle: null,
      positionSec: 0,
      durationSec: null,
      seekable: undefined,
      volume: 80,
      muted: false,
      tracks: [],
      errorMessage: null,
      engineBinaryPath: null,
      // Marco 5 (B): observação de buffer — null até o mpv reportar
      bufferingPercent: null,
      bufferedAheadSec: null,
    };

    const storedBinary = this.store.loadSettings().mpvBinaryPath ?? null;
    // settings.json pode ter sido editado à mão: passa pela mesma validação
    // do override em runtime (absoluto de unidade, .exe, sem UNC). Caminho
    // inválido é ignorado e nunca vira spawn (nitpick 3).
    if (storedBinary !== null) {
      try {
        validateBinaryPath(storedBinary);
        this.configuredPath = storedBinary;
      } catch {
        this.configuredPath = null;
      }
    }
    this.rediscover();
    this.probeVersionAsync();
  }

  // ---------------------------------------------------------------- estado

  private rediscover(): void {
    const previousBinary = this.state.engineBinaryPath;
    const result = discoverMpvBinary({
      configuredPath: this.configuredPath,
      resourcesDirs: this.resourcesDirs,
      env: this.env,
    });
    this.binarySource = result.source;
    this.state.engineBinaryPath = result.binaryPath;
    this.configuredIgnored = result.configuredIgnored;
    if (result.binaryPath === null) {
      this.binaryStatus = 'missing_binary';
      this.state.status = 'missing_binary';
      this.state.errorMessage = MISSING_BINARY_MESSAGE;
    } else {
      // o probe de versão confirma 'ready' ou rebaixa para 'invalid_binary'
      this.binaryStatus = 'ready';
      // versão fica obsoleta quando o binário muda (nitpick 4)
      if (previousBinary !== result.binaryPath) this.version = null;
      if (!this.mediaLoaded) {
        this.state.status = 'idle';
        this.state.errorMessage = null;
      }
    }
  }

  private probeVersionAsync(): void {
    const binaryPath = this.state.engineBinaryPath;
    if (binaryPath === null) return;
    void probeMpvVersion(binaryPath, this.spawnFn).then((version) => {
      if (this.state.engineBinaryPath !== binaryPath) return;
      if (version !== null) {
        this.version = version;
        this.binaryStatus = 'ready';
      } else {
        this.version = null;
        this.binaryStatus = 'invalid_binary';
      }
      this.emit();
    });
  }

  private emit(): void {
    this.revision += 1;
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  onChange(listener: PlayerStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): PlayerState {
    return {
      ...this.state,
      revision: this.revision,
      reconnectAttempt: this.state.reconnectAttempt ?? null,
      tracks: this.state.tracks.map((track) => ({ ...track })),
    };
  }

  getDiagnostics(): EngineDiagnostics {
    const binaryPath = this.state.engineBinaryPath;
    const errorMessage =
      this.binaryStatus === 'missing_binary'
        ? MISSING_BINARY_MESSAGE
        : this.binaryStatus === 'invalid_binary'
          ? INVALID_BINARY_MESSAGE
          : this.configuredIgnored !== null
            ? // configurado não existe e caiu para bundled/PATH (nitpick 2)
              `Caminho configurado não encontrado: ${this.configuredIgnored}`
            : null;
    return {
      // invalid_binary também tem arquivo, mas não é confiável para spawn
      available: binaryPath !== null && this.binaryStatus !== 'invalid_binary',
      status: this.binaryStatus,
      source: this.binarySource ?? 'none',
      configuredPath: this.configuredPath,
      binaryPath,
      version: this.version,
      errorMessage,
      logFile: this.currentLogFile,
      logMessages: [...this.logRing],
    };
  }

  private requireBinary(): string {
    const binaryPath = this.state.engineBinaryPath;
    if (binaryPath === null) {
      throw new Error(MISSING_BINARY_MESSAGE);
    }
    return binaryPath;
  }

  // -------------------------------------------------------- ciclo de vida

  async setBinaryPath(binaryPath: string | null): Promise<EngineDiagnostics> {
    if (binaryPath !== null) validateBinaryPath(binaryPath);
    this.configuredPath = binaryPath;
    this.store.saveSettings({ mpvBinaryPath: binaryPath });
    const previous = this.state.engineBinaryPath;
    // captura os headers ANTES do kill: o respawn durante reprodução os preserva
    const headers = this.activeHeaders;
    const wasPlaying = this.mediaLoaded;
    this.rediscover();
    if (this.running !== null && this.state.engineBinaryPath !== previous) {
      await this.killProcess();
      // troca de binário durante reprodução não deixa estado 'playing' com
      // mídia morta (nitpick 5): reseta como stop e só respawna se há binário
      if (wasPlaying) {
        this.resetMediaState();
        this.state.status = 'idle';
      }
      if (this.state.engineBinaryPath !== null) {
        void this.ensureProcess(headers).catch(() => {
          // erro já refletido no estado via onProcessError/onProcessClose
        });
      }
    }
    this.emit();
    this.probeVersionAsync();
    return this.getDiagnostics();
  }

  async pickBinaryPath(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: 'Selecionar binário do mpv',
      properties: ['openFile'],
      filters: [
        { name: 'Executável', extensions: ['exe'] },
        { name: 'Todos os arquivos', extensions: ['*'] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0]!;
  }

  async dispose(): Promise<void> {
    this.recordHistory();
    await this.killProcess();
    this.viewport.destroy();
    this.resetMediaState();
    this.state.status = this.state.engineBinaryPath === null ? 'missing_binary' : 'idle';
    this.emit();
  }

  /** Zera o estado de mídia (stop, dispose e troca de binário durante play). */
  private resetMediaState(): void {
    this.mediaLoaded = false;
    this.intentionalStop = true;
    this.pendingStartPositionSec = null;
    this.cancelReconnect();
    this.currentCategory = 'movie';
    this.currentUrl = '';
    this.currentHeaders = undefined;
    this.currentTitle = null;
    this.state.currentItemId = null;
    this.state.currentTitle = null;
    this.state.positionSec = 0;
    this.lastEmittedPositionFloor = 0;
    this.state.durationSec = null;
    this.state.seekable = undefined;
    this.state.tracks = [];
    this.state.errorMessage = null;
    this.state.errorDetails = undefined;
    this.attemptLogs = [];
    this.lastFileError = '';
    this.clearBufferObservation();
  }

  private killProcess(): Promise<void> {
    const task = this.lifecycle.then(() => this.killProcessInner());
    this.lifecycle = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async killProcessInner(): Promise<void> {
    const running = this.running;
    if (running === null) return;
    this.running = null;
    try {
      await running.client.send(['quit']);
    } catch {
      // processo pode já ter morrido ou o pipe pode não estar conectado: segue para o kill
    }
    running.client.close();
    running.child.kill();
  }

  // ------------------------------------------------------------- processo

  private ensureProcess(headers?: StreamHttpHeaders): Promise<RunningProcess> {
    const task = this.lifecycle.then(() => this.ensureProcessInner(headers));
    this.lifecycle = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async ensureProcessInner(headers?: StreamHttpHeaders): Promise<RunningProcess> {
    if (this.running !== null) {
      if (headersEqual(this.activeHeaders, headers)) {
        return this.running;
      }
      await this.killProcessInner();
    }
    const binaryPath = this.requireBinary();
    const hwnd = this.viewport.ensure();
    this.pipeSeq += 1;
    const suffix = randomBytes(4).toString('hex');
    const pipeName = `${this.pipeNamePrefix}-${process.pid}-${this.pipeSeq}-${suffix}`;
    // observabilidade: um arquivo de log por processo no diretório de logs do
    // app (podado após 7 dias); sem logDir configurado, segue sem --log-file.
    const logFile =
      this.logDir === null ? null : join(this.logDir, `mpv-${process.pid}-${this.pipeSeq}.log`);
    if (logFile !== null) {
      try {
        mkdirSync(this.logDir!, { recursive: true });
      } catch {
        // sem permissão de escrita: segue sem --log-file
      }
    }
    const args: string[] = [
      `--wid=${hwnd}`,
      `--input-ipc-server=${pipeName}`,
      // hwdec auto-safe para TODAS as mídias (Marco 5 C): o override
      // --hwdec=no por regex de H.265 no título foi removido — o auto-safe
      // do d3d11 cobre H.265 nos drivers atuais (probe t_411f6481).
      '--hwdec=auto-safe',
      // cache de shaders GPU: <userData>/shader-cache em runtime, diretório
      // isolado em testes; sem shaderCacheDir configurado, sem flags (C).
      ...(this.shaderCacheDir !== null
        ? ['--gpu-shader-cache=yes', `--gpu-shader-cache-dir=${this.shaderCacheDir}`]
        : []),
      '--osc=no',
      '--idle=yes',
      '--force-window=yes',
      ...RESILIENT_ARGS,
      // endurecimento (sem config/scripts externos nem bindings de teclado que
      // encerrariam o mpv com uma tecla):
      '--no-config',
      '--load-scripts=no',
      '--ytdl=no',
      '--input-default-bindings=no',
      '--input-vo-keyboard=no',
      '--terminal=no',
      // UA padrão quando o item não traz #EXTVLCOPT: alguns CDNs rejeitam
      // requisições sem User-Agent (probe t_abf1f2be)
      ...(headers?.userAgent ? [] : [`--user-agent=${DEFAULT_USER_AGENT}`]),
      // casa o estado atual do motor: volume/mute do usuário sobrevivem ao
      // respawn (R2-B6) em vez de sempre voltar a 80/no-mute
      `--volume=${this.state.volume}`,
      `--mute=${this.state.muted ? 'yes' : 'no'}`,
      ...buildHeaderArgs(headers),
    ];
    if (logFile !== null) {
      args.push(`--log-file=${logFile}`, '--msg-level=all=v');
    }
    const child = this.spawnFn(binaryPath, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    const client = this.connectPipe(pipeName);
    const running: RunningProcess = { child, client, pipeName };
    this.currentLogFile = logFile;
    // registra ANTES do await connect: callbacks de processo concorrentes
    // encontram a identidade correta e não derrubam outro processo (B5).
    this.running = running;
    child.on('error', (error) => this.onProcessError(running, error));
    child.on('close', () => this.onProcessClose(running));
    client.onEvent((event) => this.onMpvEvent(event, running));
    try {
      await client.connect();
      await this.registerObservers(client);
      // observabilidade: assina os log-message do mpv via JSON IPC (ring
      // buffer sanitizado exposto em diagnósticos); melhor esforço.
      // Aridade real validada no mpv 0.42 bundled (probe t_62906c2a): um
      // único argumento (nível mínimo). A forma antiga de 5 elementos era
      // rejeitada com "invalid parameter" e engolida pelo .catch — nenhum
      // log-message chegava ao ring.
      await client.send(['request_log_messages', 'info']).catch(() => undefined);
    } catch (error) {
      client.close();
      child.kill();
      if (this.running === running) {
        this.running = null;
        this.activeHeaders = undefined;
        this.state.status = 'error';
        this.state.errorMessage = `${PIPE_CONNECT_ERROR_MESSAGE}: ${error instanceof Error ? error.message : String(error)}`;
        this.emit();
      }
      throw error;
    }
    this.activeHeaders = headers;
    return running;
  }

  private async registerObservers(client: IpcClient): Promise<void> {
    for (const [index, name] of OBSERVED_PROPERTIES.entries()) {
      // Forma de array é a única aceita pelo protocolo JSON IPC do mpv em
      // qualquer versão; a forma estruturada {name:...} é rejeitada com
      // "invalid parameter" pelo build bundled 0.42 dev (E2E M3).
      await client.send(['observe_property', index + 1, name]);
    }
  }

  private onProcessError(running: RunningProcess, error: Error): void {
    if (this.running !== running) return; // processo antigo: ignora
    this.running = null;
    running.client.close();
    // mata o filho e zera mediaLoaded: sem isto o processo sobrevive ao erro
    // de spawn e o estado fica inconsistente (nitpick 12)
    try {
      running.child.kill();
    } catch {
      // processo pode já ter morrido
    }
    this.activeHeaders = undefined;
    this.mediaLoaded = false;
    this.clearBufferObservation();
    // ao vivo: morte do processo é queda transitória — reconecta com backoff
    if (this.currentCategory === 'live' && !this.intentionalStop) {
      this.scheduleReconnect();
      return;
    }
    this.state.status = 'error';
    this.state.errorMessage = `Falha no processo mpv: ${error.message}`;
    this.emit();
  }

  private onProcessClose(running: RunningProcess): void {
    if (this.running !== running) return; // processo antigo: ignora
    this.running = null;
    running.client.close();
    this.activeHeaders = undefined;
    this.mediaLoaded = false;
    this.clearBufferObservation();
    if (this.intentionalStop) {
      this.state.status = 'idle';
    } else if (this.currentCategory === 'live') {
      // eof silencioso do servidor ou morte do filho: reconexão com backoff
      // em vez de erro genérico (sintoma "carrega ~2 s e morre")
      this.scheduleReconnect();
      return;
    } else {
      this.state.status = 'error';
      this.state.errorMessage = UNEXPECTED_EXIT_MESSAGE;
    }
    this.emit();
  }

  // --------------------------------------------------------------- eventos

  private onMpvEvent(event: IpcEvent, running: RunningProcess): void {
    if (this.running !== running) return; // eventos de processo antigo: ignora
    if (event.event === 'log-message') {
      this.pushLogMessage(event);
      return;
    }
    if (event.event === 'property-change') {
      const name = event.name;
      const data = event.data;
      if (name === 'time-pos' && typeof data === 'number') {
        this.state.positionSec = data;
        const floor = Math.floor(data);
        if (floor !== this.lastEmittedPositionFloor) {
          this.lastEmittedPositionFloor = floor;
          this.emit();
        }
        return;
      }
      if (name === 'duration' && typeof data === 'number') {
        // bug 4: em ao vivo o demuxer reporta a duração do cache do .ts
        // (~45 s → 1:10 no buffer), não a duração real — durationSec fica
        // null e a UI não mostra uma barra de progresso falsa.
        if (this.currentCategory === 'live') return;
        this.state.durationSec = data;
        this.emit();
        return;
      }
      if (name === 'pause' && typeof data === 'boolean' && this.mediaLoaded) {
        this.state.status = data ? 'paused' : 'playing';
        this.emit();
        return;
      }
      if (name === 'volume' && typeof data === 'number') {
        this.state.volume = Math.min(100, Math.max(0, Math.round(data)));
        this.emit();
        return;
      }
      if (name === 'mute' && typeof data === 'boolean') {
        this.state.muted = data;
        this.emit();
        return;
      }
      if (name === 'paused-for-cache' && typeof data === 'boolean') {
        // Independente de mediaLoaded: com --cache-pause-initial=yes o mpv
        // pode pausar para cache ANTES do file-loaded (pré-buffer inicial).
        // A UI nunca pode mostrar "Reproduzindo" enquanto o cache enche.
        const wasPaused = this.pausedForCache;
        this.pausedForCache = data;
        if (data && !wasPaused && this.state.status === 'playing') {
          this.state.status = 'buffering';
          this.emit();
        } else if (
          !data &&
          wasPaused &&
          this.state.status === 'buffering' &&
          // durante reconexão ao vivo o 'buffering' é da queda, não do cache:
          // o retorno a 'playing' cabe ao file-loaded da reconexão
          this.state.reconnectAttempt == null
        ) {
          this.state.status = 'playing';
          this.emit();
        }
        return;
      }
      if (name === 'seekable' && typeof data === 'boolean') {
        this.state.seekable = data;
        this.emit();
        return;
      }
      if (name === 'cache-buffering-state') {
        // Marco 5 (B): percentual 0–100 do cache durante pré-buffer/re-buffer;
        // null quando o mpv não reporta (sem mídia carregada).
        this.state.bufferingPercent =
          typeof data === 'number' ? Math.min(100, Math.max(0, Math.round(data))) : null;
        this.scheduleBufferEmit();
        return;
      }
      if (name === 'demuxer-cache-duration') {
        // Marco 5 (B): segundos de mídia já pré-carregada à frente da posição.
        this.state.bufferedAheadSec = typeof data === 'number' ? Math.round(data * 10) / 10 : null;
        this.scheduleBufferEmit();
        return;
      }
      if (name === 'track-list') {
        // HLS pode revelar trilhas depois do file-loaded (nitpick 10)
        this.state.tracks = mapTracks(data);
        this.emit();
        return;
      }
      if (
        name === 'idle-active' &&
        data === true &&
        !this.mediaLoaded &&
        !this.intentionalStop &&
        // só volta ao idle a partir de reprodução ativa: ended/error nunca são
        // sobrescritos (com --idle=yes o mpv emite idle-active=true logo após
        // todo end-file — NB-2), e durante loading a janela é do spawn→loadfile
        // (R2-B2).
        (this.state.status === 'playing' ||
          this.state.status === 'paused' ||
          this.state.status === 'buffering')
      ) {
        this.state.status = 'idle';
        this.emit();
      }
      return;
    }
    if (event.event === 'file-loaded') {
      this.mediaLoaded = true;
      // stream voltou: reconexão (se havia) é concluída com sucesso
      this.cancelReconnect();
      // pré-buffer em andamento (paused-for-cache chegou antes do
      // file-loaded com --cache-pause-initial): segue em 'buffering' até o
      // cache encher — a UI não mostra "Reproduzindo" antes da hora
      this.state.status = this.pausedForCache ? 'buffering' : 'playing';
      this.state.errorMessage = null;
      this.state.errorDetails = undefined;
      this.emit();
      // retomada diferida: seek só depois que o mpv inicializou o arquivo
      // (fallback quando as options do loadfile foram rejeitadas — B1 R1)
      if (this.pendingStartPositionSec !== null) {
        const pending = this.pendingStartPositionSec;
        this.pendingStartPositionSec = null;
        void running.client.send(['seek', pending, 'absolute']).catch(() => undefined);
      }
      void this.refreshMediaInfo(running);
      return;
    }
    if (event.event === 'end-file') {
      const reason = typeof event['reason'] === 'string' ? event['reason'] : '';
      this.mediaLoaded = false;
      // fim de arquivo: observação de buffer zerada (ended/error/stop)
      this.clearBufferObservation();
      // diagnóstico da tentativa atual: file_error do mpv é capturado também
      // no ramo ao vivo (a reconexão esgotada o usa como motivo/fallback).
      if (reason === 'error') {
        this.lastFileError = typeof event['file_error'] === 'string' ? event['file_error'] : '';
      }
      // ao vivo: eof do servidor ou erro de reprodução são quedas transitórias
      // — reconexão com backoff 1/2/4 s (máx 3) em vez de morte silenciosa
      if (
        this.currentCategory === 'live' &&
        !this.intentionalStop &&
        (reason === 'eof' || reason === 'error')
      ) {
        this.scheduleReconnect();
        return;
      }
      if (reason === 'eof') {
        this.state.status = 'ended';
        this.recordHistory();
        this.emit();
      } else if (reason === 'error') {
        this.state.status = 'error';
        this.state.errorDetails = this.collectErrorDetails(this.lastFileError);
        this.state.errorMessage =
          summarizeLogReason(this.attemptLogs, this.lastFileError) ?? MEDIA_ERROR_MESSAGE;
        this.emit();
      } else if (
        reason === 'stop' &&
        !this.intentionalStop &&
        // troca de canal: loadfile … replace encerra o arquivo anterior com
        // reason 'stop'; durante loading isso não é "voltou ao idle" (R2-B2)
        this.state.status !== 'loading'
      ) {
        this.state.status = 'idle';
        this.emit();
      }
      // 'quit' e 'redirect' não exigem mudança de estado aqui.
    }
  }

  private async refreshMediaInfo(running: RunningProcess): Promise<void> {
    const stillCurrent = (): boolean => this.running === running && this.mediaLoaded;
    try {
      const trackReply = await running.client.send(['get_property', 'track-list']);
      if (!stillCurrent()) return;
      this.state.tracks = mapTracks(trackReply.data);
      this.emit();
    } catch {
      // melhor esforço: UI segue sem trilhas
    }
    // bug 4: em ao vivo o get_property duration devolve a duração do cache
    // do .ts (~45 s), não a duração real — durationSec permanece null.
    if (this.currentCategory !== 'live') {
      try {
        const durationReply = await running.client.send(['get_property', 'duration']);
        if (!stillCurrent()) return;
        if (typeof durationReply.data === 'number') {
          this.state.durationSec = durationReply.data;
          this.emit();
        }
      } catch {
        // melhor esforço
      }
    }
    try {
      const seekableReply = await running.client.send(['get_property', 'seekable']);
      if (!stillCurrent()) return;
      if (typeof seekableReply.data === 'boolean') {
        this.state.seekable = seekableReply.data;
        this.emit();
      }
    } catch {
      // melhor esforço
    }
  }

  // ----------------------------------------------------- observabilidade

  private pushLogMessage(event: IpcEvent): void {
    const level = typeof event['level'] === 'string' ? event['level'] : 'info';
    const prefix = typeof event['prefix'] === 'string' ? event['prefix'] : '';
    const text = typeof event['text'] === 'string' ? event['text'] : '';
    const line = sanitizeLogText(`[${level}]${prefix.length > 0 ? ` ${prefix}` : ''} ${text}`.trim());
    this.logRing.push(line);
    if (this.logRing.length > LOG_RING_SIZE) {
      this.logRing.splice(0, this.logRing.length - LOG_RING_SIZE);
    }
    // ring da tentativa atual: diagnóstico de erro isolado por item (spec
    // t_62906c2a item 3) — erros do item anterior não contaminam o atual.
    this.attemptLogs.push(line);
    if (this.attemptLogs.length > LOG_RING_SIZE) {
      this.attemptLogs.splice(0, this.attemptLogs.length - LOG_RING_SIZE);
    }
  }

  /**
   * Linhas sanitizadas da tentativa atual para `PlayerState.errorDetails`
   * (spec t_62906c2a item 5): `file_error` do mpv (quando há) + até
   * ERROR_DETAILS_MAX_LINES mensagens `[error]`/`[warn]` dos subsistemas
   * ffmpeg/stream/demux/vd/vo. Sem match de prefixo, qualquer `[error]`/
   * `[warn]` da tentativa entra como fallback — o diagnóstico nunca vem vazio
   * quando houve falha.
   */
  private collectErrorDetails(fileError: string): string[] {
    const details: string[] = [];
    const trimmed = fileError.trim();
    if (trimmed.length > 0) details.push(sanitizeLogText(trimmed));
    const prefixRe = new RegExp(
      `^\\[(?:error|warn)\\] (?:${ERROR_DETAIL_PREFIXES.join('|')})\\b`,
      'i',
    );
    const anyRe = /^\[(?:error|warn)\]/i;
    const candidates = this.attemptLogs.filter((line) => prefixRe.test(line));
    const picked =
      candidates.length > 0
        ? candidates
        : this.attemptLogs.filter((line) => anyRe.test(line));
    for (const line of picked.slice(-ERROR_DETAILS_MAX_LINES)) {
      if (!details.includes(line)) details.push(line);
    }
    return details.slice(0, ERROR_DETAILS_MAX_LINES);
  }

  /** Poda logs mpv antigos (>7 dias) do diretório de logs na construção. */
  private pruneOldLogs(): void {
    if (this.logDir === null) return;
    try {
      const cutoff = Date.now() - LOG_MAX_AGE_MS;
      for (const name of readdirSync(this.logDir)) {
        if (!name.startsWith('mpv-') || !name.endsWith('.log')) continue;
        const full = join(this.logDir, name);
        try {
          if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
        } catch {
          // arquivo pode ter sido removido entre readdir e stat
        }
      }
    } catch {
      // diretório pode ainda não existir
    }
  }

  // ------------------------------------------------------- buffer (Marco 5)

  /**
   * Zera a observação de buffer (spec Marco 5 B): `bufferingPercent`/
   * `bufferedAheadSec` voltam a null, o timer de throttle é cancelado e o
   * estado `pausedForCache` é limpo. Chamado em play(), resetMediaState()
   * (stop/dispose/troca de binário), end-file (ended/error/stop) e morte de
   * processo. Quem chama emite em seguida — o helper não emite.
   */
  private clearBufferObservation(): void {
    if (this.bufferTimer !== null) {
      clearTimeout(this.bufferTimer);
      this.bufferTimer = null;
    }
    this.bufferEmitDirty = false;
    this.lastBufferEmitAt = 0;
    this.pausedForCache = false;
    this.state.bufferingPercent = null;
    this.state.bufferedAheadSec = null;
  }

  /**
   * Emit com throttle (~250–500 ms; padrão 300) para as props de buffer: o
   * estado é atualizado síncronamente pelo handler, mas o emit à UI é
   * agrupado — leading edge imediato e trailing edge no fim da janela, sem
   * emit redundante quando o valor não mudou desde o último emit.
   */
  private scheduleBufferEmit(): void {
    this.bufferEmitDirty = true;
    const now = Date.now();
    const elapsed = now - this.lastBufferEmitAt;
    if (elapsed >= this.bufferThrottleMs) {
      this.flushBufferEmit(now);
      return;
    }
    if (this.bufferTimer !== null) return; // trailing já agendado
    this.bufferTimer = setTimeout(() => {
      this.bufferTimer = null;
      this.flushBufferEmit(Date.now());
    }, this.bufferThrottleMs - elapsed);
  }

  private flushBufferEmit(now: number): void {
    if (!this.bufferEmitDirty) return;
    this.bufferEmitDirty = false;
    this.lastBufferEmitAt = now;
    this.emit();
  }

  // ------------------------------------------------------------- reconexão

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.state.reconnectAttempt = null;
  }

  /**
   * Queda transitória de canal ao vivo: backoff 1/2/4 s até 3 tentativas.
   * Esgotadas, o canal para em `error` com motivo resumido derivado do ring
   * buffer de logs (sem URL nem credenciais).
   */
  private scheduleReconnect(): void {
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > RECONNECT_MAX_ATTEMPTS) {
      // esgotadas: motivo e detalhes vêm do ring da tentativa atual (não do
      // ring global — erros de item anterior não contaminam este diagnóstico)
      this.state.errorDetails = this.collectErrorDetails(this.lastFileError);
      this.failWithReason(
        summarizeLogReason(this.attemptLogs, this.lastFileError) ?? MEDIA_ERROR_MESSAGE,
      );
      return;
    }
    const delay =
      this.reconnectBackoffMs[
        Math.min(this.reconnectAttempts, this.reconnectBackoffMs.length) - 1
      ] ?? 1000;
    this.state.status = 'buffering';
    this.state.errorMessage = null;
    this.state.reconnectAttempt = this.reconnectAttempts;
    this.emit();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect();
    }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    if (this.currentUrl === '' || this.intentionalStop) return;
    try {
      // processo pode ter morrido junto com o stream: respawna se preciso
      const proc =
        this.running !== null ? this.running : await this.ensureProcess(this.currentHeaders);
      // follow-up t_5a821011 (bug 4): o respawn nasce só com a linha de base
      // estática do spawn — reaplica o set_property stream-lavf-o por
      // categoria antes do loadfile, igual a play(). Mesma falha não fatal:
      // sem reconnect_at_eof/reconnect_on_network_error o loop de reconexão
      // em ~1:10 voltaria após um crash em canal ao vivo.
      await proc.client
        .send([
          'set_property',
          'stream-lavf-o',
          this.currentCategory === 'live' ? LIVE_STREAM_LAVF_O : VOD_STREAM_LAVF_O,
        ])
        .catch(() => undefined);
      await proc.client.send(['loadfile', this.currentUrl, 'replace']);
    } catch {
      // falha transitória: agenda a próxima tentativa (ou o erro final)
      this.scheduleReconnect();
    }
  }

  private failWithReason(reason: string): void {
    this.state.status = 'error';
    this.state.errorMessage = reason;
    this.state.reconnectAttempt = null;
    this.reconnectAttempts = 0;
    this.emit();
  }

  // -------------------------------------------------------------- histórico

  private recordHistory(): void {
    const itemId = this.state.currentItemId;
    if (itemId === null) return;
    // posição de canal ao vivo não é retomada: não polui o histórico
    if (this.currentCategory === 'live') return;
    this.store.recordWatch(itemId, new Date().toISOString(), Math.floor(this.state.positionSec));
  }

  private findCatalogItem(itemId: string): MediaItem | undefined {
    try {
      // lookup indexado (ADR-002): sem re-parsear o NDJSON a cada play (nitpick 6)
      return this.store.findItemById(itemId);
    } catch {
      return undefined;
    }
  }

  // ----------------------------------------------------------------- ações

  async play(request: PlayMediaRequest): Promise<void> {
    // resolve streamUrl/headers/category pelo catálogo: não confia no renderer
    const item = this.findCatalogItem(request.itemId);
    const url = sanitizeStreamUrl(item?.streamUrl ?? request.streamUrl);
    const headers = sanitizeHttpHeaders(item?.headers ?? request.headers);
    const category = item?.category ?? request.category;
    this.requireBinary();
    // guarda defensiva: itens ao vivo não têm posição de retomada — o
    // startPositionSec do histórico é ignorado para eles (t_abf1f2be)
    const start = category === 'live' ? undefined : request.startPositionSec;
    if (start !== undefined && (!Number.isFinite(start) || start < 0)) {
      throw new Error('startPositionSec inválida');
    }
    // troca de item sem stop prévio: grava o histórico do item anterior
    if (this.state.currentItemId !== null && this.state.currentItemId !== request.itemId) {
      this.recordHistory();
    }
    // contexto do item atual: base da reconexão ao vivo (hwdec é uniforme —
    // auto-safe para todas as mídias, Marco 5 C)
    this.currentCategory = category ?? 'movie';
    this.currentUrl = url;
    this.currentHeaders = headers;
    this.currentTitle = request.title;
    this.cancelReconnect();
    // nova tentativa: observação de buffer zerada (spec Marco 5 B)
    this.clearBufferObservation();
    // estado 'loading' emitido ANTES do spawn+connect: a UI recebe feedback
    // imediato mesmo que o connect leve até 5 s (nitpick 7)
    this.state.currentItemId = request.itemId;
    this.state.currentTitle = request.title;
    this.state.positionSec = start ?? 0;
    this.lastEmittedPositionFloor = Math.floor(this.state.positionSec);
    this.state.durationSec = null;
    this.state.tracks = [];
    this.state.seekable = category !== 'live';
    this.state.errorMessage = null;
    this.state.errorDetails = undefined;
    // nova tentativa: ring de diagnóstico isolado (spec t_62906c2a item 3)
    this.attemptLogs = [];
    this.lastFileError = '';
    this.state.status = 'loading';
    this.mediaLoaded = false;
    this.intentionalStop = false;
    this.emit();
    const proc = await this.ensureProcess(headers); // falha já emitida como 'error'
    // bug 4: opções lavf de reconexão por categoria ANTES de cada loadfile —
    // com --curl-enabled=no o HTTP passa pelo FFmpeg/lavf, que só honra
    // reconnect quando a opção está no stream atual (a flag estática do spawn
    // é a linha de base; aqui o valor certo por item sobrepõe). Falha do
    // set_property é não fatal: o loadfile segue com a linha de base.
    await proc.client
      .send([
        'set_property',
        'stream-lavf-o',
        category === 'live' ? LIVE_STREAM_LAVF_O : VOD_STREAM_LAVF_O,
      ])
      .catch(() => undefined);
    // Forma de array: o build mpv bundled (0.42 dev) rejeita comandos
    // estruturados {name:...} com "invalid parameter" (descoberto no E2E M3).
    // Retomada (start > 0): options na forma posicional do loadfile —
    // ['loadfile', url, 'replace', '-1', 'start=<n>'] — aceitas pelo mpv
    // bundled (probe E2E M3: início em 5.45s). Um seek enviado antes do
    // file-loaded era rejeitado com a reprodução ainda não inicializada e o
    // erro era engolido silenciosamente (B1 rodada 1). Se o build rejeitar as
    // options, cai para loadfile simples + seek diferido no file-loaded.
    this.pendingStartPositionSec = null;
    try {
      if (start !== undefined && start > 0) {
        try {
          await proc.client.send(['loadfile', url, 'replace', '-1', `start=${start}`]);
        } catch {
          this.pendingStartPositionSec = start;
          await proc.client.send(['loadfile', url, 'replace']);
        }
      } else {
        await proc.client.send(['loadfile', url, 'replace']);
      }
    } catch (error) {
      this.pendingStartPositionSec = null;
      // falha do loadfile não pode deixar o estado preso em 'loading' (R2-B3):
      // contrato exige falha assíncrona como status 'error'
      this.state.status = 'error';
      this.state.errorMessage = `${MEDIA_ERROR_MESSAGE}: ${
        error instanceof Error ? error.message : String(error)
      }`;
      this.emit();
      throw error;
    }
    // força pause=no: o mpv nunca deve abrir pausado após o loadfile
    await proc.client.send(['set_property', 'pause', false]).catch(() => undefined);
  }

  async pause(): Promise<void> {
    this.requireBinary();
    // pausa também durante buffering/loading: o usuário pode interromper
    // antes do arquivo carregar (nitpick 9)
    if (
      this.state.status !== 'playing' &&
      this.state.status !== 'buffering' &&
      this.state.status !== 'loading'
    ) {
      return;
    }
    const proc = this.running;
    if (proc === null) return;
    await proc.client.send(['set_property', 'pause', true]);
    this.state.status = 'paused';
    this.emit();
  }

  async resume(): Promise<void> {
    this.requireBinary();
    if (this.state.status !== 'paused') return;
    const proc = this.running;
    if (proc === null) return;
    await proc.client.send(['set_property', 'pause', false]);
    this.state.status = 'playing';
    this.emit();
  }

  async stop(): Promise<void> {
    this.requireBinary();
    this.recordHistory();
    // marca ANTES do send: se o pipe já morreu, o close não vira
    // 'erro inesperado' e o estado ainda reseta (nitpick 11)
    this.intentionalStop = true;
    this.cancelReconnect();
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['stop']).catch(() => undefined);
    }
    this.resetMediaState();
    this.state.status = 'idle';
    this.emit();
  }

  async seek(positionSec: number, mode: SeekMode = 'absolute'): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(positionSec)) {
      throw new Error('Posição de seek inválida');
    }
    // negativo só é inválido no modo absoluto; relativo pode voltar no tempo
    // (R2-B4)
    if (mode === 'absolute' && positionSec < 0) {
      throw new Error('Posição de seek inválida');
    }
    // no-op quando não há certeza de seek: inclusive após stop(), quando
    // seekable fica undefined com o processo vivo (R2-B4)
    if (this.state.seekable !== true) return;
    const proc = this.running;
    if (proc === null) return;
    await proc.client.send(['seek', positionSec, mode]);
    this.state.positionSec =
      mode === 'relative' ? Math.max(0, this.state.positionSec + positionSec) : positionSec;
    this.lastEmittedPositionFloor = Math.floor(this.state.positionSec);
    this.emit();
  }

  async setVolume(volume: number): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(volume)) throw new Error('Volume inválido');
    const clamped = Math.min(100, Math.max(0, Math.round(volume)));
    // atualiza o estado mesmo sem processo: o valor pedido vale para o
    // próximo spawn e para a UI; sem processo não há o que enviar (R2-B6)
    this.state.volume = clamped;
    this.emit();
    const proc = this.running;
    if (proc === null) return;
    await proc.client.send(['set_property', 'volume', clamped]).catch(() => undefined);
  }

  async setMuted(muted: boolean): Promise<void> {
    this.requireBinary();
    this.state.muted = muted;
    this.emit();
    const proc = this.running;
    if (proc === null) return;
    await proc.client.send(['set_property', 'mute', muted]).catch(() => undefined);
  }

  async selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void> {
    this.requireBinary();
    const property = type === 'audio' ? 'aid' : 'sid';
    const proc = this.running;
    if (proc === null) return;
    // `null` desativa a faixa: o mpv usa 'no', não -1 (options.rst)
    await proc.client.send(['set_property', property, trackId ?? 'no']);
    // Selecione a trilha do tipo solicitado; trilhas do outro tipo mantêm seu estado.
    this.state.tracks = this.state.tracks.map((track) => ({
      ...track,
      selected: track.type === type ? track.id === trackId : track.selected,
    }));
    this.emit();
  }

  async setViewport(bounds: PlayerViewportBounds): Promise<void> {
    validateViewport(bounds);
    this.viewport.setBounds(bounds);
  }
}