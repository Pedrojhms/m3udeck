import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  EngineDiagnostics,
  IptvBridgeApi,
  MediaItem,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
} from '@iptv/contracts';
import { usePlayerViewport } from '../hooks/usePlayerViewport.js';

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

function trackLabel(track: MediaTrack): string {
  const base = track.title ?? (track.type === 'audio' ? 'Faixa de áudio' : 'Legenda');
  const lang = track.lang ? ` (${track.lang})` : '';
  const codec = track.codec ? ` · ${track.codec}` : '';
  return `${base}${lang}${codec}`;
}

export function PlayerPanel({ bridge, selected, state, diagnostics, onDiagnostics }: PlayerPanelProps) {
  const [error, setError] = useState<string | null>(null);
  const [binaryPathInput, setBinaryPathInput] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // Última requisição de play bem-sucedida em estrutura: o retry a repete.
  const lastRequestRef = useRef<PlayMediaRequest | null>(null);

  usePlayerViewport(bridge, viewportRef);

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

  const requestFor = useCallback(
    (item: MediaItem): PlayMediaRequest => ({
      itemId: item.id,
      title: item.title,
      streamUrl: item.streamUrl,
      headers: item.headers,
      startPositionSec: item.lastPositionSec,
    }),
    [],
  );

  const play = () => {
    if (!selected) return;
    const request = requestFor(selected);
    lastRequestRef.current = request;
    void run(() => bridge.player.play(request));
  };

  const retry = () => {
    const request = lastRequestRef.current ?? (selected ? requestFor(selected) : null);
    if (!request) return;
    lastRequestRef.current = request;
    void run(() => bridge.player.play(request));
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

  const reDiagnose = () => {
    setError(null);
    bridge.player
      .getDiagnostics()
      .then(onDiagnostics)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  const useManualPath = () => {
    const path = binaryPathInput.trim();
    if (!path) return;
    setError(null);
    bridge.player
      .setBinaryPath(path)
      .then((next) => {
        onDiagnostics(next);
        setBinaryPathInput('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  // Fullscreen: o contrato não expõe canal IPC dedicado, então a UI usa a
  // Fullscreen API do renderer sobre a própria viewport do player; os bounds
  // seguem sincronizados via setViewport e o motor reposiciona a janela.
  useEffect(() => {
    const onChange = (): void => {
      setIsFullscreen(document.fullscreenElement === viewportRef.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = () => {
    const element = viewportRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      const request = element.requestFullscreen?.();
      if (request) void request.catch(() => undefined);
    }
  };

  const status = state?.status ?? 'idle';
  const isPlaying = status === 'playing';
  const isPaused = status === 'paused';
  const isVod = state?.durationSec != null && state.durationSec > 0;
  const showSeekBar = isVod && status !== 'idle' && status !== 'missing_binary';
  const showLiveBadge = !isVod && status !== 'idle' && status !== 'missing_binary';
  const audioTracks = (state?.tracks ?? []).filter((track) => track.type === 'audio');
  const subTracks = (state?.tracks ?? []).filter((track) => track.type === 'sub');
  const selectedAudioId = audioTracks.find((track) => track.selected)?.id ?? null;
  const selectedSubId = subTracks.find((track) => track.selected)?.id ?? null;

  return (
    <aside className="player-panel" aria-label="Player">
      <h2>Player</h2>

      {/* Viewport dedicada: o motor nativo (mpv) é embutido nesta região via
          --wid; os bounds são sincronizados continuamente por setViewport. */}
      <div
        className={`player-viewport${isFullscreen ? ' fullscreen' : ''}`}
        data-testid="player-viewport"
        ref={viewportRef}
        aria-label="Viewport do player"
      />

      {missingBinary ? (
        <div className="player-warning" data-testid="missing-binary-warning" role="alert">
          <p>
            Motor <code>mpv</code> não encontrado. Conclua o fluxo guiado para reproduzir:
          </p>
          <ol className="player-steps">
            <li>Escolha o executável <code>mpv.exe</code> ou informe o caminho manualmente.</li>
            <li>Confirme com <strong>Diagnosticar</strong> até o motor aparecer como disponível.</li>
          </ol>
          {diagnostics != null ? (
            <p className="player-diag" data-testid="diagnostics-info">
              {diagnostics.binaryPath != null ? (
                <>
                  Caminho atual: <code>{diagnostics.binaryPath}</code>
                </>
              ) : (
                'Nenhum caminho configurado.'
              )}
              {diagnostics.version != null ? <> · Versão: {diagnostics.version}</> : null}
              {diagnostics.errorMessage != null ? <> · {diagnostics.errorMessage}</> : null}
            </p>
          ) : null}
          <div className="player-warning-actions">
            <button type="button" data-testid="pick-binary-btn" onClick={() => void chooseBinary()}>
              Escolher mpv.exe…
            </button>
            <button type="button" data-testid="re-diagnose-btn" onClick={reDiagnose}>
              Diagnosticar
            </button>
          </div>
          <div className="location-row">
            <input
              data-testid="binary-path-input"
              aria-label="Caminho do mpv.exe"
              placeholder="C:\Tools\mpv\mpv.exe"
              value={binaryPathInput}
              onChange={(event) => setBinaryPathInput(event.target.value)}
            />
            <button
              type="button"
              data-testid="use-path-btn"
              disabled={binaryPathInput.trim().length === 0}
              onClick={useManualPath}
            >
              Usar caminho
            </button>
          </div>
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

      {status === 'loading' ? (
        <p className="player-indicator" data-testid="player-loading" role="status">
          Carregando…
        </p>
      ) : null}
      {status === 'buffering' ? (
        <p className="player-indicator" data-testid="player-buffering" role="status">
          Bufferizando…
        </p>
      ) : null}
      {status === 'error' ? (
        <div className="player-error-block" data-testid="player-error-block" role="alert">
          <p data-testid="player-error-message">
            {state?.errorMessage ?? 'Erro desconhecido na reprodução.'}
          </p>
          <button
            type="button"
            data-testid="retry-btn"
            disabled={lastRequestRef.current == null && selected == null}
            onClick={retry}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      {showSeekBar ? (
        <div className="player-seek">
          <input
            type="range"
            min={0}
            max={state?.durationSec ?? 0}
            step={1}
            data-testid="seek-slider"
            aria-label="Posição da reprodução"
            value={Math.min(state?.positionSec ?? 0, state?.durationSec ?? 0)}
            onChange={(event) => void run(() => bridge.player.seek(Number(event.target.value)))}
          />
        </div>
      ) : null}
      {showLiveBadge ? (
        <span className="player-live" data-testid="player-live">
          Ao vivo
        </span>
      ) : null}

      <div className="player-controls">
        <button type="button" data-testid="play-btn" disabled={!selected} onClick={play}>
          Reproduzir
        </button>
        <button
          type="button"
          data-testid="pause-btn"
          disabled={!isPlaying && !isPaused}
          onClick={() => void run(() => (isPaused ? bridge.player.resume() : bridge.player.pause()))}
        >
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
        <button
          type="button"
          data-testid="fullscreen-btn"
          aria-pressed={isFullscreen}
          aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? 'Sair' : 'Tela cheia'}
        </button>
      </div>

      {audioTracks.length > 0 ? (
        <label className="field">
          <span>Áudio</span>
          <select
            data-testid="audio-track-select"
            aria-label="Faixa de áudio"
            value={selectedAudioId != null ? String(selectedAudioId) : ''}
            onChange={(event) =>
              void run(() =>
                bridge.player.selectTrack('audio', event.target.value === '' ? null : Number(event.target.value)),
              )
            }
          >
            {selectedAudioId == null ? <option value="">Sem faixa</option> : null}
            {audioTracks.map((track) => (
              <option key={track.id} value={String(track.id)}>
                {trackLabel(track)}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {subTracks.length > 0 ? (
        <label className="field">
          <span>Legenda</span>
          <select
            data-testid="sub-track-select"
            aria-label="Faixa de legenda"
            value={selectedSubId != null ? String(selectedSubId) : ''}
            onChange={(event) =>
              void run(() =>
                bridge.player.selectTrack('sub', event.target.value === '' ? null : Number(event.target.value)),
              )
            }
          >
            <option value="">Desligadas</option>
            {subTracks.map((track) => (
              <option key={track.id} value={String(track.id)}>
                {trackLabel(track)}
              </option>
            ))}
          </select>
        </label>
      ) : null}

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