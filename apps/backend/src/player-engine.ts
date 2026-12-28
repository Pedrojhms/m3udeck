import type {
  EngineDiagnostics,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
  PlayerViewportBounds,
  StreamHttpHeaders,
} from '@iptv/contracts';
import { dialog } from 'electron';
import { discoverMpvBinary, probeMpvVersion, type BinarySource } from './mpv-discovery.js';
import { MpvIpcClient, type IpcClient, type IpcEvent } from './mpv-ipc.js';
import { buildHttpHeaderFields, sanitizeHttpHeaders, sanitizeStreamUrl } from './mpv-security.js';
import { defaultSpawn, type SpawnFn } from './spawn.js';
import type { Store } from './store.js';
import type { ViewportHost } from './viewport-host.js';

export const MISSING_BINARY_MESSAGE = 'Binário do mpv não configurado';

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
  seek(positionSec: number): Promise<void>;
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
    });
  }
  return tracks;
}

function headersEqual(a: StreamHttpHeaders | undefined, b: StreamHttpHeaders | undefined): boolean {
  return (a?.userAgent ?? null) === (b?.userAgent ?? null) && (a?.referrer ?? null) === (b?.referrer ?? null);
}

function validateViewport(bounds: PlayerViewportBounds): void {
  if (
    !Number.isFinite(bounds.x) ||
    !Number.isFinite(bounds.y) ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width < 0 ||
    bounds.height < 0
  ) {
    throw new Error('Viewport inválido');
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
  private version: string | null = null;
  private configuredPath: string | null = null;
  private running: RunningProcess | null = null;
  private activeHeaders: StreamHttpHeaders | undefined = undefined;
  private mediaLoaded = false;
  private intentionalStop = false;
  private lastEmittedPositionFloor = 0;
  private pipeSeq = 0;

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
      volume: 80,
      muted: false,
      tracks: [],
      errorMessage: null,
      engineBinaryPath: null,
    };

    this.configuredPath = this.store.loadSettings().mpvBinaryPath ?? null;
    this.rediscover();
    this.probeVersionAsync();
  }

  // ---------------------------------------------------------------- estado

  private rediscover(): void {
    const result = discoverMpvBinary({
      configuredPath: this.configuredPath,
      resourcesDirs: this.resourcesDirs,
      env: this.env,
    });
    this.binarySource = result.source;
    this.state.engineBinaryPath = result.binaryPath;
    if (result.binaryPath === null) {
      this.state.status = 'missing_binary';
      this.state.errorMessage = MISSING_BINARY_MESSAGE;
    } else if (!this.mediaLoaded) {
      this.state.status = 'idle';
      this.state.errorMessage = null;
    }
  }

  private probeVersionAsync(): void {
    const binaryPath = this.state.engineBinaryPath;
    if (binaryPath === null) return;
    void probeMpvVersion(binaryPath, this.spawnFn).then((version) => {
      if (version !== null && this.state.engineBinaryPath === binaryPath) {
        this.version = version;
        this.emit();
      }
    });
  }

  private emit(): void {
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
    return { ...this.state, tracks: this.state.tracks.map((track) => ({ ...track })) };
  }

  getDiagnostics(): EngineDiagnostics {
    const binaryPath = this.state.engineBinaryPath;
    return {
      available: binaryPath !== null,
      binaryPath,
      version: this.version,
      errorMessage: binaryPath === null ? MISSING_BINARY_MESSAGE : null,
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
    this.configuredPath = binaryPath;
    this.store.saveSettings({ mpvBinaryPath: binaryPath });
    const previous = this.state.engineBinaryPath;
    this.rediscover();
    this.emit();
    if (this.running !== null && this.state.engineBinaryPath !== previous) {
      await this.killProcess();
      if (this.state.engineBinaryPath !== null) {
        void this.ensureProcess(this.activeHeaders).catch(() => {
          // erro já refletido no estado via onProcessError
        });
      }
    }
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
    this.mediaLoaded = false;
    this.state.status = this.state.engineBinaryPath === null ? 'missing_binary' : 'idle';
    this.state.currentItemId = null;
    this.state.currentTitle = null;
    this.state.positionSec = 0;
    this.state.durationSec = null;
    this.emit();
  }

  private async killProcess(): Promise<void> {
    const running = this.running;
    if (running === null) return;
    this.running = null;
    this.activeHeaders = undefined;
    try {
      await running.client.send(['quit']);
    } catch {
      // processo pode já ter morrido: segue para o kill
    }
    running.client.close();
    running.child.kill();
  }

  // ------------------------------------------------------------- processo

  private async ensureProcess(headers?: StreamHttpHeaders): Promise<RunningProcess> {
    if (this.running !== null) {
      if (headersEqual(this.activeHeaders, headers)) {
        return this.running;
      }
      await this.killProcess();
    }
    const binaryPath = this.requireBinary();
    const hwnd = this.viewport.ensure();
    this.pipeSeq += 1;
    const pipeName = `${this.pipeNamePrefix}-${process.pid}-${this.pipeSeq}`;
    const args: string[] = [
      `--wid=${hwnd}`,
      `--input-ipc-server=${pipeName}`,
      '--hwdec=auto-safe',
      '--osc=no',
      '--idle=yes',
      '--force-window=yes',
      '--no-console',
      '--no-video-title-show',
    ];
    const headerFields = buildHttpHeaderFields(headers);
    if (headerFields !== undefined) {
      args.push(`--http-header-fields=${headerFields}`);
    }
    const child = this.spawnFn(binaryPath, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    const client = this.connectPipe(pipeName);
    child.on('error', (error) => this.onProcessError(error));
    child.on('close', () => this.onProcessClose());
    client.onEvent((event) => this.onMpvEvent(event));
    await client.connect();
    this.activeHeaders = headers;
    this.running = { child, client, pipeName };
    return this.running;
  }

  private onProcessError(error: Error): void {
    if (this.running === null) return;
    this.running = null;
    this.activeHeaders = undefined;
    this.state.status = 'error';
    this.state.errorMessage = `Falha no processo mpv: ${error.message}`;
    this.emit();
  }

  private onProcessClose(): void {
    if (this.running === null) return;
    this.running = null;
    this.activeHeaders = undefined;
    if (this.mediaLoaded) {
      this.state.status = 'error';
      this.state.errorMessage = 'Processo mpv terminou inesperadamente';
    } else if (!this.intentionalStop) {
      this.state.status = 'error';
      this.state.errorMessage = 'Processo mpv terminou inesperadamente';
    } else {
      this.state.status = 'idle';
    }
    this.emit();
  }

  // --------------------------------------------------------------- eventos

  private onMpvEvent(event: IpcEvent): void {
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
      if (name === 'idle-active' && data === true && !this.mediaLoaded && !this.intentionalStop) {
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
      void this.refreshMediaInfo();
      return;
    }
    if (event.event === 'end') {
      this.mediaLoaded = false;
      this.state.status = 'ended';
      this.recordHistory();
      this.emit();
    }
  }

  private async refreshMediaInfo(): Promise<void> {
    const running = this.running;
    if (running === null) return;
    try {
      const trackReply = await running.client.send(['get_property', 'track-list']);
      this.state.tracks = mapTracks(trackReply.data);
      this.emit();
    } catch {
      // melhor esforço: UI segue sem trilhas
    }
    try {
      const durationReply = await running.client.send(['get_property', 'duration']);
      if (typeof durationReply.data === 'number') {
        this.state.durationSec = durationReply.data;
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

  // ----------------------------------------------------------------- ações

  async play(request: PlayMediaRequest): Promise<void> {
    const url = sanitizeStreamUrl(request.streamUrl);
    const headers = sanitizeHttpHeaders(request.headers);
    this.requireBinary();
    const proc = await this.ensureProcess(headers);
    this.state.currentItemId = request.itemId;
    this.state.currentTitle = request.title;
    this.state.positionSec = request.startPositionSec ?? 0;
    this.lastEmittedPositionFloor = Math.floor(this.state.positionSec);
    this.state.durationSec = null;
    this.state.errorMessage = null;
    this.state.status = 'loading';
    this.mediaLoaded = false;
    this.intentionalStop = false;
    this.emit();
    const command: unknown[] = ['loadfile', url, 'replace'];
    const start = request.startPositionSec;
    if (start !== undefined && Number.isFinite(start) && start > 0) {
      command.push({ start });
    }
    await proc.client.send(command);
  }

  async pause(): Promise<void> {
    this.requireBinary();
    if (this.state.status !== 'playing') return;
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['set_property', 'pause', true]);
    }
    this.state.status = 'paused';
    this.emit();
  }

  async resume(): Promise<void> {
    this.requireBinary();
    if (this.state.status !== 'paused') return;
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['set_property', 'pause', false]);
    }
    this.state.status = 'playing';
    this.emit();
  }

  async stop(): Promise<void> {
    this.requireBinary();
    this.recordHistory();
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['stop']);
    }
    this.intentionalStop = true;
    this.mediaLoaded = false;
    this.state.status = 'idle';
    this.state.currentItemId = null;
    this.state.currentTitle = null;
    this.state.positionSec = 0;
    this.lastEmittedPositionFloor = 0;
    this.state.durationSec = null;
    this.emit();
  }

  async seek(positionSec: number): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(positionSec) || positionSec < 0) {
      throw new Error('Posição de seek inválida');
    }
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['seek', positionSec, 'absolute']);
    }
    this.state.positionSec = positionSec;
    this.lastEmittedPositionFloor = Math.floor(positionSec);
    this.emit();
  }

  async setVolume(volume: number): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(volume)) throw new Error('Volume inválido');
    this.state.volume = Math.min(100, Math.max(0, Math.round(volume)));
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['set_property', 'volume', this.state.volume]);
    }
    this.emit();
  }

  async setMuted(muted: boolean): Promise<void> {
    this.requireBinary();
    this.state.muted = muted;
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['set_property', 'mute', muted]);
    }
    this.emit();
  }

  async selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void> {
    this.requireBinary();
    const property = type === 'audio' ? 'aid' : 'sid';
    const proc = this.running;
    if (proc !== null) {
      await proc.client.send(['set_property', property, trackId ?? -1]);
    }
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