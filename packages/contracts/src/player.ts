import type { StreamHttpHeaders } from './playlist.js';

export type PlayerStatus =
  | 'idle'
  | 'loading'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'error'
  | 'missing_binary';

export interface MediaTrack {
  id: number;
  type: 'audio' | 'sub';
  title?: string;
  lang?: string;
  codec?: string;
  selected: boolean;
}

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
  streamUrl: string;
  headers?: StreamHttpHeaders;
  startPositionSec?: number;
}

export interface PlayerState {
  status: PlayerStatus;
  currentItemId: string | null;
  currentTitle: string | null;
  positionSec: number;
  durationSec: number | null;
  volume: number; // 0..100
  muted: boolean;
  tracks: MediaTrack[];
  errorMessage: string | null;
  engineBinaryPath: string | null;
}

export interface EngineDiagnostics {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  errorMessage: string | null;
}
