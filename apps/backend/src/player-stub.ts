import { dialog } from 'electron';
import type {
  EngineDiagnostics,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
  PlayerViewportBounds,
} from '@iptv/contracts';

const MISSING_BINARY_MESSAGE = 'Binário do mpv não configurado';

export type PlayerStateListener = (state: PlayerState) => void;

/**
 * Stub seguro do Player (Marco 1): registra o comportamento de todos os
 * canais `IPC_CHANNELS.PLAYER_*` sem spawnar `mpv` ainda (Marco 2).
 * Estado coerente: `idle` com binário configurado, `missing_binary` sem ele.
 * Toda mutação de estado é notificada aos listeners (Main emite
 * `IPC_CHANNELS.PLAYER_STATE_CHANGED` para as janelas abertas).
 */
export class PlayerStub {
  private state: PlayerState = {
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

  private readonly listeners = new Set<PlayerStateListener>();

  /** Registra listener de mudanças de estado; retorna função de remoção. */
  onChange(listener: PlayerStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  getDiagnostics(): EngineDiagnostics {
    const binaryPath = this.state.engineBinaryPath;
    return {
      available: binaryPath !== null,
      binaryPath,
      version: null,
      errorMessage: binaryPath === null ? MISSING_BINARY_MESSAGE : null,
    };
  }

  getState(): PlayerState {
    return { ...this.state, tracks: this.state.tracks.map((track) => ({ ...track })) };
  }

  setBinaryPath(binaryPath: string | null): EngineDiagnostics {
    this.state.engineBinaryPath = binaryPath;
    this.state.errorMessage = null;
    this.state.status = binaryPath === null ? 'missing_binary' : 'idle';
    this.emit();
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

  private requireBinary(): void {
    if (this.state.engineBinaryPath === null) {
      throw new Error(MISSING_BINARY_MESSAGE);
    }
  }

  async play(request: PlayMediaRequest): Promise<void> {
    this.requireBinary();
    this.state.currentItemId = request.itemId;
    this.state.currentTitle = request.title;
    this.state.positionSec = request.startPositionSec ?? 0;
    this.state.durationSec = null;
    this.state.errorMessage = null;
    this.state.status = 'idle';
    this.emit();
  }

  async pause(): Promise<void> {
    this.requireBinary();
    if (this.state.status === 'playing') {
      this.state.status = 'paused';
      this.emit();
    }
  }

  async resume(): Promise<void> {
    this.requireBinary();
    if (this.state.status === 'paused') {
      this.state.status = 'playing';
      this.emit();
    }
  }

  async stop(): Promise<void> {
    this.requireBinary();
    this.state.status = 'idle';
    this.state.currentItemId = null;
    this.state.currentTitle = null;
    this.state.positionSec = 0;
    this.state.durationSec = null;
    this.emit();
  }

  async seek(positionSec: number): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(positionSec) || positionSec < 0) {
      throw new Error('Posição de seek inválida');
    }
    this.state.positionSec = positionSec;
    this.emit();
  }

  async setVolume(volume: number): Promise<void> {
    this.requireBinary();
    if (!Number.isFinite(volume)) throw new Error('Volume inválido');
    this.state.volume = Math.min(100, Math.max(0, Math.round(volume)));
    this.emit();
  }

  async setMuted(muted: boolean): Promise<void> {
    this.requireBinary();
    this.state.muted = muted;
    this.emit();
  }

  async selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void> {
    this.requireBinary();
    // Selecione a trilha do tipo solicitado; trilhas do outro tipo mantêm seu estado.
    const tracks: MediaTrack[] = this.state.tracks.map((track) => ({
      ...track,
      selected: track.type === type ? track.id === trackId : track.selected,
    }));
    this.state.tracks = tracks;
    this.emit();
  }

  async setViewport(bounds: PlayerViewportBounds): Promise<void> {
    this.requireBinary();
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
}