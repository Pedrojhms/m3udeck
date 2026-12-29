import type { PlaylistSyncProgress } from '../api/progress.js';

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB`;
  }
  if (bytes >= 1_000) {
    return `${(bytes / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} KB`;
  }
  return `${bytes} B`;
}

/**
 * Barra de progresso por fonte durante o sync em escala: percentual de
 * download (quando o tamanho total é conhecido) ou itens parseados ao vivo,
 * conforme a fase do evento `PLAYLIST_SYNC_PROGRESS`.
 */
export function SyncProgressBar({ progress }: { progress: PlaylistSyncProgress }) {
  const { phase, receivedBytes, totalBytes, parsedCount } = progress;

  if (phase === 'download' && receivedBytes != null && totalBytes != null && totalBytes > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((receivedBytes / totalBytes) * 100)));
    return (
      <div
        className="sync-progress"
        data-testid="sync-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={`Download da playlist: ${percent}%`}
      >
        <div className="sync-progress-fill" style={{ width: `${percent}%` }} />
        <span className="sync-progress-label" data-testid="sync-progress-label">
          Baixando {percent}% — {formatBytes(receivedBytes)} de {formatBytes(totalBytes)}
        </span>
      </div>
    );
  }

  if (phase === 'download') {
    return (
      <div className="sync-progress indeterminate" data-testid="sync-progress" role="progressbar" aria-label="Baixando playlist">
        <div className="sync-progress-fill" />
        <span className="sync-progress-label" data-testid="sync-progress-label">
          Baixando{receivedBytes != null ? ` — ${formatBytes(receivedBytes)} recebidos` : '…'}
        </span>
      </div>
    );
  }

  if (phase === 'parse') {
    return (
      <div className="sync-progress indeterminate" data-testid="sync-progress" role="progressbar" aria-label="Processando itens da playlist">
        <div className="sync-progress-fill" />
        <span className="sync-progress-label" data-testid="sync-progress-label">
          Processando{parsedCount != null ? ` — ${parsedCount.toLocaleString('pt-BR')} itens parseados` : '…'}
        </span>
      </div>
    );
  }

  return (
    <div className="sync-progress indeterminate" data-testid="sync-progress" role="progressbar" aria-label="Salvando catálogo">
      <div className="sync-progress-fill" />
      <span className="sync-progress-label" data-testid="sync-progress-label">
        Salvando no catálogo…
      </span>
    </div>
  );
}