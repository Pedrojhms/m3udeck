import { useState } from 'react';
import type { EngineDiagnostics, IptvBridgeApi, MediaItem, PlayerState } from '@iptv/contracts';

interface PlayerPanelProps {
  bridge: IptvBridgeApi;
  selected: MediaItem | null;
  state: PlayerState | null;
  diagnostics: EngineDiagnostics | null;
  onDiagnostics: (diagnostics: EngineDiagnostics) => void;
}

function formatSeconds(value: number): string {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function PlayerPanel({ bridge, selected, state, diagnostics, onDiagnostics }: PlayerPanelProps) {
  const [error, setError] = useState<string | null>(null);

  const missingBinary =
    (diagnostics != null && !diagnostics.available) || state?.status === 'missing_binary';

  const run = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const play = () => {
    if (!selected) return;
    void run(() =>
      bridge.player.play({
        itemId: selected.id,
        title: selected.title,
        streamUrl: selected.streamUrl,
        headers: selected.headers,
        startPositionSec: selected.lastPositionSec,
      }),
    );
  };

  const chooseBinary = async () => {
    setError(null);
    try {
      const path = await bridge.player.pickBinaryPath();
      if (path) {
        const next = await bridge.player.setBinaryPath(path);
        onDiagnostics(next);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const status = state?.status ?? 'idle';
  const isPlaying = status === 'playing';
  const isPaused = status === 'paused';

  return (
    <aside className="player-panel" aria-label="Player">
      <h2>Player</h2>

      {missingBinary ? (
        <div className="player-warning" data-testid="missing-binary-warning" role="alert">
          <p>Motor <code>mpv</code> não encontrado. Escolha o executável para reproduzir.</p>
          <button type="button" data-testid="pick-binary-btn" onClick={() => void chooseBinary()}>
            Escolher mpv.exe…
          </button>
        </div>
      ) : null}

      <div className="player-now" data-testid="player-now">
        {selected ? (
          <>
            <span className="player-title">{selected.title}</span>
            <span className="player-group">{selected.groupTitle}</span>
          </>
        ) : (
          <span className="player-empty">Nenhum item selecionado. Clique em um item do catálogo.</span>
        )}
      </div>

      <div className="player-status">
        <span className={`player-status-badge status-${status}`} data-testid="player-status">
          {status}
        </span>
        <span className="player-time">
          {formatSeconds(state?.positionSec ?? 0)}
          {state?.durationSec != null ? ` / ${formatSeconds(state.durationSec)}` : ''}
        </span>
      </div>

      <div className="player-controls">
        <button type="button" data-testid="play-btn" disabled={!selected} onClick={play}>
          Reproduzir
        </button>
        <button type="button" data-testid="pause-btn" disabled={!isPlaying && !isPaused} onClick={() => void run(() => (isPaused ? bridge.player.resume() : bridge.player.pause()))}>
          {isPaused ? 'Retomar' : 'Pausar'}
        </button>
        <button
          type="button"
          data-testid="stop-btn"
          disabled={status === 'idle' || status === 'missing_binary'}
          onClick={() => void run(() => bridge.player.stop())}
        >
          Parar
        </button>
      </div>

      <div className="player-volume">
        <label className="field">
          <span>Volume</span>
          <input
            type="range"
            min={0}
            max={100}
            data-testid="volume-slider"
            aria-label="Volume"
            value={state?.volume ?? 80}
            onChange={(event) => void run(() => bridge.player.setVolume(Number(event.target.value)))}
          />
        </label>
        <label className="field checkbox-field">
          <input
            type="checkbox"
            data-testid="mute-toggle"
            aria-label="Mudo"
            checked={state?.muted ?? false}
            onChange={(event) => void run(() => bridge.player.setMuted(event.target.checked))}
          />
          <span>Mudo</span>
        </label>
      </div>

      {error ? (
        <p className="player-error" role="alert">
          {error}
        </p>
      ) : null}
    </aside>
  );
}