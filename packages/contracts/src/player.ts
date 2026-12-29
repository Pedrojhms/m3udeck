import type { MediaCategory, StreamHttpHeaders } from './playlist.js';

export type PlayerStatus =
  | 'idle'
  | 'loading'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error'
  | 'missing_binary';

export type MediaTrackType = 'audio' | 'sub';

export interface MediaTrack {
  id: number;
  type: MediaTrackType;
  title?: string;
  lang?: string;
  codec?: string;
  selected: boolean;
  isDefault?: boolean;
  forced?: boolean;
}

/**
 * Coordenadas da viewport do player em CSS pixels (DIPs) relativos à área de
 * conteúdo da janela (ex.: obtidos via `Element.getBoundingClientRect()`).
 * O processo Main é responsável por arredondar e converter esses valores para
 * coordenadas físicas/de tela ao posicionar a janela nativa do vídeo.
 */
export interface PlayerViewportBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

export interface PlayMediaRequest {
  itemId: string;
  title: string;
  /**
   * URL do stream ou caminho local validado pela allowlist de segurança no
   * processo Main (`http:`, `https:`, ou arquivo local explicitamente
   * importado). Valores iniciados por `-` ou esquemas fora da allowlist são
   * rejeitados para evitar argument injection no `mpv`.
   */
  streamUrl: string;
  category?: MediaCategory;
  headers?: StreamHttpHeaders;
  startPositionSec?: number;
}

export interface PlayerState {
  status: PlayerStatus;
  currentItemId: string | null;
  currentTitle: string | null;
  positionSec: number;
  durationSec: number | null;
  /** Indica se a mídia atual suporta seek (ex.: `false` para streams ao vivo sem seek). */
  seekable?: boolean;
  /** Contador monotônico incrementado a cada emissão de snapshot de estado. */
  revision?: number;
  volume: number; // 0..100
  muted: boolean;
  tracks: MediaTrack[];
  errorMessage: string | null;
  /**
   * Linhas sanitizadas (~10–15) do mpv da tentativa de reprodução atual
   * ([error]/[warn] de ffmpeg/stream/demux/vd/vo + event.file_error), para o
   * bloco "Detalhes técnicos" do erro no Renderer. Opcional/retrocompatível.
   */
  errorDetails?: string[];
  engineBinaryPath: string | null;
  /**
   * Tentativa de reconexão ativa para canais ao vivo (1..3) enquanto o motor
   * aguarda o próximo backoff após uma queda transitória do stream; ausente ou
   * `null` quando não há reconexão em andamento. O indicador de reconexão na
   * UI é responsabilidade do frontend (cartão companheiro).
   */
  reconnectAttempt?: number | null;
  /**
   * Percentual de bufferização reportado pelo mpv (`cache-buffering-state`,
   * 0–100) durante pré-buffer/re-buffer; `null`/ausente quando o motor não
   * reporta. Opcional/retrocompatível (Marco 5, Ponto B).
   */
  bufferingPercent?: number | null;
  /**
   * Segundos de mídia já pré-carregados à frente da posição atual
   * (`demuxer-cache-duration`); `null`/ausente quando desconhecido. Usado para
   * a faixa de trecho pré-carregado na barra de seek (Marco 5, Ponto B).
   */
  bufferedAheadSec?: number | null;
}

/**
 * Diagnóstico de descoberta e disponibilidade do binário `mpv`.
 * Ordem de descoberta: caminho configurado pelo usuário (`configured`) ->
 * binário empacotado com o app (`bundled`) -> `PATH` do sistema (`path`).
 */
export interface EngineDiagnostics {
  available: boolean;
  /** Estado estruturado da verificação do binário `mpv`. */
  status?: 'ready' | 'missing_binary' | 'invalid_binary';
  /** Origem do binário selecionado segundo a ordem: usuário (`configured`) -> empacotado (`bundled`) -> `PATH` (`path`), ou `none` se ausente. */
  source?: 'configured' | 'bundled' | 'path' | 'none';
  /** Caminho de override configurado manualmente pelo usuário, ou `null` quando em descoberta automática. */
  configuredPath?: string | null;
  binaryPath: string | null;
  version: string | null;
  errorMessage: string | null;
  /**
   * Caminho do `--log-file` do processo mpv atual (diretório de logs do app),
   * ou `null` quando nenhum diretório de logs foi configurado.
   */
  logFile?: string | null;
  /**
   * Ring buffer sanitizado (~200 mensagens mais recentes, mais antiga primeiro)
   * dos eventos `log-message` do mpv recebidos via JSON IPC. URLs e credenciais
   * são mascaradas antes de exposição.
   */
  logMessages?: string[];
}
