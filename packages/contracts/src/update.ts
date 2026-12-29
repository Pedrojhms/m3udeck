/**
 * Contratos de atualização (Marco 4): checagem de versão via GitHub Releases,
 * auto-update NSIS (electron-updater) e aviso in-app para a versão Portable.
 */

/** Formato de distribuição detectado em runtime. */
export type UpdateMode = 'nsis' | 'portable';

/** Estado do ciclo de vida da atualização. */
export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/** Resultado de uma checagem de versão contra a GitHub Release. */
export interface UpdateCheckResult {
  mode: UpdateMode;
  status: UpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** URL da GitHub Release com a versão mais recente. */
  releaseUrl: string | null;
  /** Notas da release (obrigatórias na Release). */
  releaseNotes: string | null;
  /** Nome do asset do formato atual (ex.: `M3UDeck-Setup-0.2.0.exe`). */
  assetName: string | null;
  /** Timestamp ISO da última checagem; `null` se nunca foi checada. */
  checkedAt: string | null;
  /** Último erro (rede, checksum etc.); `null` quando não há. */
  error: string | null;
}

/** Payload do evento `UPDATE_STATE_CHANGED`. */
export interface UpdateStateChangedEvent {
  status: UpdateStatus;
  /** Progresso de download (0-100), apenas em `'downloading'` (NSIS). */
  progressPercent: number | null;
  /** Snapshot completo quando a checagem termina; `null` enquanto em andamento. */
  result: UpdateCheckResult | null;
}
