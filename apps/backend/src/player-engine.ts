import { randomBytes } from 'node:crypto';
import type {
  EngineDiagnostics,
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
import type { Store } from './store.js';
import type { ViewportHost } from './viewport-host.js';

export const MISSING_BINARY_MESSAGE = 'Binário do mpv não configurado';
export const INVALID_BINARY_MESSAGE = 'Binário mpv inválido: não respondeu a --version';
export const UNEXPECTED_EXIT_MESSAGE = 'Processo mpv terminou inesperadamente';
export const PIPE_CONNECT_ERROR_MESSAGE = 'Falha ao conectar ao pipe do mpv';
export const MEDIA_ERROR_MESSAGE = 'Erro ao reproduzir a mídia';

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

  constructor(deps: PlayerEngineDeps) {
    this.store = deps.store;
    this.resourcesDirs = deps.resourcesDirs;
    this.viewport = deps.viewport;
    this.env = deps.env ?? process.env;
    this.spawnFn = deps.spawn ?? defaultSpawn;
    this.connectPipe = deps.connectPipe ?? ((pipeName) => new MpvIpcClient(pipeName));
    this.pipeNamePrefix = deps.pipeNamePrefix ?? '\\\\.\\pipe\\iptv-player-mpv';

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
    this.state.currentItemId = null;
    this.state.currentTitle = null;
    this.state.positionSec = 0;
    this.lastEmittedPositionFloor = 0;
    this.state.durationSec = null;
    this.state.seekable = undefined;
    this.state.tracks = [];
    this.state.errorMessage = null;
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
    const args: string[] = [
      `--wid=${hwnd}`,
      `--input-ipc-server=${pipeName}`,
      '--hwdec=auto-safe',
      '--osc=no',
      '--idle=yes',
      '--force-window=yes',
      // endurecimento (sem config/scripts externos nem bindings de teclado que
      // encerrariam o mpv com uma tecla):
      '--no-config',
      '--load-scripts=no',
      '--ytdl=no',
      '--input-default-bindings=no',
      '--input-vo-keyboard=no',
      '--terminal=no',
      // casa o estado atual do motor: volume/mute do usuário sobrevivem ao
      // respawn (R2-B6) em vez de sempre voltar a 80/no-mute
      `--volume=${this.state.volume}`,
      `--mute=${this.state.muted ? 'yes' : 'no'}`,
      ...buildHeaderArgs(headers),
    ];
    const child = this.spawnFn(binaryPath, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    const client = this.connectPipe(pipeName);
    const running: RunningProcess = { child, client, pipeName };
    // registra ANTES do await connect: callbacks de processo concorrentes
    // encontram a identidade correta e não derrubam outro processo (B5).
    this.running = running;
    child.on('error', (error) => this.onProcessError(running, error));
    child.on('close', () => this.onProcessClose(running));
    client.onEvent((event) => this.onMpvEvent(event, running));
    try {
      await client.connect();
      await this.registerObservers(client);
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
    if (this.intentionalStop) {
      this.state.status = 'idle';
    } else {
      this.state.status = 'error';
      this.state.errorMessage = UNEXPECTED_EXIT_MESSAGE;
    }
    this.emit();
  }

  // --------------------------------------------------------------- eventos

  private onMpvEvent(event: IpcEvent, running: RunningProcess): void {
    if (this.running !== running) return; // eventos de processo antigo: ignora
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
      if (name === 'paused-for-cache' && typeof data === 'boolean' && this.mediaLoaded) {
        if (data && this.state.status === 'playing') {
          this.state.status = 'buffering';
          this.emit();
        } else if (!data && this.state.status === 'buffering') {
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
      this.state.status = 'playing';
      this.state.errorMessage = null;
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
      if (reason === 'eof') {
        this.state.status = 'ended';
        this.recordHistory();
        this.emit();
      } else if (reason === 'error') {
        this.state.status = 'error';
        this.state.errorMessage = MEDIA_ERROR_MESSAGE;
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

  // -------------------------------------------------------------- histórico

  private recordHistory(): void {
    const itemId = this.state.currentItemId;
    if (itemId === null) return;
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
    const start = request.startPositionSec;
    if (start !== undefined && (!Number.isFinite(start) || start < 0)) {
      throw new Error('startPositionSec inválida');
    }
    // troca de item sem stop prévio: grava o histórico do item anterior
    if (this.state.currentItemId !== null && this.state.currentItemId !== request.itemId) {
      this.recordHistory();
    }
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
    this.state.status = 'loading';
    this.mediaLoaded = false;
    this.intentionalStop = false;
    this.emit();
    const proc = await this.ensureProcess(headers); // falha já emitida como 'error'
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