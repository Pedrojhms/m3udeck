import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  EngineDiagnostics,
  IptvBridgeApi,
  MediaItem,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
} from '@m3udeck/contracts';
import { usePlayerViewport } from '../hooks/usePlayerViewport.js';
import { playRequestFor } from '../lib/playRequest.js';
import { buildDiagnosticReport, deriveStreamErrorReason } from '../lib/streamError.js';

/** Máximo de tentativas de reconexão ao vivo (espelha RECONNECT_MAX_ATTEMPTS do backend). */
const RECONNECT_MAX_ATTEMPTS = 3;

interface PlayerPanelProps {
  bridge: IptvBridgeApi;
  selected: MediaItem | null;
  state: PlayerState | null;
  diagnostics: EngineDiagnostics | null;
  onDiagnostics: (diagnostics: EngineDiagnostics) => void;
  /** Modo Teatro: o vídeo ocupa a área principal (catálogo/sidebar recolhidos). */
  theater: boolean;
  onToggleTheater: () => void;
  /** Sinal de reprodução em 1 ação (duplo clique/Enter/▶) disparado pelo App. */
  playSignal: { item: MediaItem; nonce: number } | null;
  /** O App registra aqui o toggle de tela cheia para o atalho global F. */
  fullscreenToggleRef: RefObject<(() => void) | null>;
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
  const flag = track.forced ? ' · forçada' : track.isDefault ? ' · padrão' : '';
  return `${base}${lang}${codec}${flag}`;
}

function sourceLabel(source: NonNullable<EngineDiagnostics['source']>): string {
  switch (source) {
    case 'configured':
      return 'configurada pelo usuário';
    case 'bundled':
      return 'empacotada com o app';
    case 'path':
      return 'PATH do sistema';
    default:
      return 'nenhuma';
  }
}

export function PlayerPanel({
  bridge,
  selected,
  state,
  diagnostics,
  onDiagnostics,
  theater,
  onToggleTheater,
  playSignal,
  fullscreenToggleRef,
}: PlayerPanelProps) {
  const [error, setError] = useState<string | null>(null);
  const [binaryPathInput, setBinaryPathInput] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Valor local do seek durante o arraste: evita que o slider brigue com o
  // positionSec vindo do estado até o usuário soltar (commit no release).
  const [seekDrag, setSeekDrag] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // Última requisição de play em estrutura: o retry a repete.
  const [lastRequest, setLastRequest] = useState<PlayMediaRequest | null>(null);

  const missingBinary =
    (diagnostics != null && !diagnostics.available) || state?.status === 'missing_binary';
  // O contrato (packages/contracts/src/player.ts) reporta o motivo estruturado
  // da verificação do binário: 'invalid_binary' quando o caminho configurado
  // existe mas não é um mpv válido. O aviso ramifica o texto por esse status.
  const invalidBinary = diagnostics?.status === 'invalid_binary';

  // A viewport força o reenvio das bounds quando o motor destrava/trava
  // (missing_binary): bounds rejeitadas não podem ficar presas no dedupe.
  usePlayerViewport(bridge, viewportRef, missingBinary ? 'blocked' : 'ready');

  const run = useCallback(async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const requestFor = playRequestFor;

  const play = () => {
    if (!selected) return;
    const request = requestFor(selected);
    setLastRequest(request);
    void run(() => bridge.player.play(request));
  };

  // Reprodução em 1 ação (duplo clique/Enter/▶ na linha): o App já selecionou
  // o item e incrementou o nonce; aqui o play roda com o tratamento de erro
  // padrão do painel. O nonce garante que repetições do mesmo item disparam.
  useEffect(() => {
    if (playSignal == null) return;
    const request = playRequestFor(playSignal.item);
    setLastRequest(request);
    void run(() => bridge.player.play(request));
  }, [playSignal, bridge, run]);

  // Expõe o toggle de tela cheia ao App para o atalho global F.
  useEffect(() => {
    fullscreenToggleRef.current = toggleFullscreen;
    return () => {
      fullscreenToggleRef.current = null;
    };
  });

  const retry = () => {
    const request = lastRequest ?? (selected ? requestFor(selected) : null);
    if (!request) return;
    setLastRequest(request);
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
    // Validação leve: o caminho deve apontar para o executável (terminado em
    // .exe) e não pode começar com "-" (evita argument injection no mpv).
    if (path.startsWith('-') || !path.toLowerCase().endsWith('.exe')) {
      setError('Caminho inválido: informe o mpv.exe (terminado em .exe, sem iniciar com "-").');
      return;
    }
    setError(null);
    bridge.player
      .setBinaryPath(path)
      .then((next) => {
        onDiagnostics(next);
        setBinaryPathInput('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  // Restore automático: setBinaryPath(null) limpa o override do usuário e
  // reexecuta a descoberta (configurada → empacotada → PATH).
  const restoreAuto = () => {
    setError(null);
    bridge.player
      .setBinaryPath(null)
      .then((next) => {
        onDiagnostics(next);
        setBinaryPathInput('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  // Commit do seek só no release do arraste (pointerup/keyup/blur): durante o
  // arraste apenas o valor local muda, sem inundar o IPC. O valor local é
  // liberado após o seek confirmar, evitando o piscar de volta para a
  // posição antiga antes do novo snapshot chegar.
  const commitSeek = (value: number): void => {
    void run(() => bridge.player.seek(value)).then(() => setSeekDrag(null));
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
  // `seekable` é a verdade do contrato; o fallback por duração cobre snapshots
  // antigos (retrocompatibilidade). seekable === false → selo "Ao vivo".
  const seekEnabled = state?.seekable ?? (state?.durationSec != null && state.durationSec > 0);
  const mediaActive = status !== 'idle' && status !== 'missing_binary';
  // O slider absoluto só faz sentido com duração conhecida; ao vivo com DVR
  // (seekable sem duração) mantém apenas os saltos relativos ±10s. Em erro os
  // controles de seek ficam ocultos: a posição atual não é confiável até a
  // reprodução ser restaurada (cartão companheiro do bug mpv).
  const showSeekControls = seekEnabled && mediaActive && status !== 'error';
  const showSeekBar = showSeekControls && state?.durationSec != null;
  // Indicador de reconexão ao vivo: o contrato reporta a tentativa ativa
  // (1..3) enquanto o motor aguarda o próximo backoff após uma queda.
  const reconnectAttempt = state?.reconnectAttempt ?? null;
  const reconnecting = reconnectAttempt != null && reconnectAttempt > 0;
  // Motivo resumido do bloco de erro: padrão claro em errorMessage, senão
  // resumo de errorDetails (tentativa atual), senão de logMessages do motor.
  // Todas as linhas já chegam sanitizadas do backend; o fallback bruto é
  // sanitizado de novo aqui para nunca vazar URL/credencial.
  const errorReason =
    status === 'error'
      ? deriveStreamErrorReason({
          errorMessage: state?.errorMessage ?? null,
          errorDetails: state?.errorDetails ?? null,
          logMessages: diagnostics?.logMessages ?? null,
        })
      : null;
  // Selo "Ao vivo" apenas em reprodução de fato: loading/error são transitórios
  // e um VOD não deve piscar o selo com seekable falso momentâneo.
  const showLiveBadge =
    !seekEnabled && (status === 'playing' || status === 'paused' || status === 'buffering');
  const audioTracks = (state?.tracks ?? []).filter((track) => track.type === 'audio');
  const subTracks = (state?.tracks ?? []).filter((track) => track.type === 'sub');
  const selectedAudioId = audioTracks.find((track) => track.selected)?.id ?? null;
  const selectedSubId = subTracks.find((track) => track.selected)?.id ?? null;

  // Feedback do "Copiar diagnóstico" some sozinha após 2s.
  const [copyFeedback, setCopyFeedback] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (copyFeedback == null) return;
    const timer = setTimeout(() => setCopyFeedback(null), 2000);
    return () => clearTimeout(timer);
  }, [copyFeedback]);

  // Ao entrar em erro, os diagnostics são re-solicitados: o ring buffer de
  // logMessages só reflete a tentativa que falhou no momento da falha, e o
  // motivo resumido do bloco de erro é derivado dessas linhas sanitizadas.
  useEffect(() => {
    if (status !== 'error') return;
    bridge.player
      .getDiagnostics()
      .then(onDiagnostics)
      .catch(() => undefined);
  }, [status, bridge, onDiagnostics]);

  const copyDiagnostics = async (): Promise<void> => {
    const report = buildDiagnosticReport({
      title: state?.currentTitle ?? selected?.title ?? null,
      itemId: state?.currentItemId ?? selected?.id ?? null,
      status,
      logFile: diagnostics?.logFile ?? null,
      errorMessage: state?.errorMessage ?? null,
      errorDetails: state?.errorDetails ?? null,
      logMessages: diagnostics?.logMessages ?? null,
    });
    try {
      const clipboard = navigator.clipboard;
      if (clipboard == null) throw new Error('clipboard indisponível');
      await clipboard.writeText(report);
      setCopyFeedback('copied');
    } catch {
      setCopyFeedback('failed');
    }
  };

  return (
    <aside className={`player-panel${theater ? ' theater' : ''}`} aria-label="Player">
      <div className="player-header">
        <h2>Player</h2>
        <button
          type="button"
          className="theater-btn"
          data-testid="theater-btn"
          aria-pressed={theater}
          aria-label={theater ? 'Sair do modo teatro' : 'Expandir para modo teatro'}
          title="Modo teatro (T)"
          onClick={onToggleTheater}
        >
          {theater ? 'Reduzir' : 'Expandir'}
        </button>
      </div>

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
          {invalidBinary ? (
            <p data-testid="invalid-binary-message">
              Binário configurado inválido:{' '}
              <code>{diagnostics?.configuredPath ?? diagnostics?.binaryPath ?? 'caminho informado'}</code>{' '}
              não é um executável <code>mpv</code> válido.
            </p>
          ) : (
            <p>
              Motor <code>mpv</code> não encontrado. Conclua o fluxo guiado para reproduzir:
            </p>
          )}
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
              {diagnostics.source != null ? <> · Origem: {sourceLabel(diagnostics.source)}</> : null}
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
            {invalidBinary ? (
              <button type="button" data-testid="restore-auto-warning-btn" onClick={restoreAuto}>
                Restaurar detecção automática
              </button>
            ) : null}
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

      {diagnostics != null && diagnostics.configuredPath != null && !invalidBinary ? (
        <div className="player-engine-source" data-testid="engine-source">
          <span>
            Binário: <code>{diagnostics.configuredPath}</code> (configurado pelo usuário)
          </span>
          <button type="button" data-testid="restore-auto-btn" onClick={restoreAuto}>
            Restaurar detecção automática
          </button>
        </div>
      ) : null}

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
      {reconnecting ? (
        <p className="player-indicator player-reconnect" data-testid="player-reconnect" role="status">
          Reconectando… (tentativa {reconnectAttempt}/{RECONNECT_MAX_ATTEMPTS})
        </p>
      ) : null}
      {status === 'error' ? (
        <div className="player-error-block" data-testid="player-error-block" role="alert">
          <p data-testid="player-error-message">
            {errorReason ?? 'Erro desconhecido na reprodução.'}
          </p>
          <details className="player-error-details" data-testid="error-details">
            <summary>Detalhes técnicos</summary>
            {state?.errorDetails != null && state.errorDetails.length > 0 ? (
              <ul data-testid="error-details-list">
                {state.errorDetails.map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            ) : (
              <p data-testid="error-details-empty">Nenhum detalhe técnico para esta tentativa.</p>
            )}
            <button
              type="button"
              data-testid="copy-diagnostics-btn"
              onClick={() => void copyDiagnostics()}
            >
              Copiar diagnóstico
            </button>
            {copyFeedback != null ? (
              <span className="player-copy-feedback" data-testid="copy-feedback" role="status">
                {copyFeedback === 'copied' ? 'Diagnóstico copiado.' : 'Falha ao copiar.'}
              </span>
            ) : null}
          </details>
          <button
            type="button"
            data-testid="retry-btn"
            disabled={lastRequest == null && selected == null}
            onClick={retry}
          >
            Tentar novamente
          </button>
        </div>
      ) : null}

      {showSeekControls ? (
        <div className="player-seek">
          {showSeekBar ? (
            <input
              type="range"
              min={0}
              max={state?.durationSec ?? 0}
              step={1}
              data-testid="seek-slider"
              aria-label="Posição da reprodução"
              value={seekDrag ?? Math.min(state?.positionSec ?? 0, state?.durationSec ?? 0)}
              onChange={(event) => setSeekDrag(Number(event.target.value))}
              onPointerUp={() => {
                if (seekDrag != null) commitSeek(seekDrag);
              }}
              onKeyUp={() => {
                if (seekDrag != null) commitSeek(seekDrag);
              }}
              onBlur={() => {
                if (seekDrag != null) commitSeek(seekDrag);
              }}
            />
          ) : null}
          <button
            type="button"
            data-testid="seek-back-btn"
            aria-label="Voltar 10 segundos"
            onClick={() => void run(() => bridge.player.seek(-10, 'relative'))}
          >
            −10s
          </button>
          <button
            type="button"
            data-testid="seek-forward-btn"
            aria-label="Avançar 10 segundos"
            onClick={() => void run(() => bridge.player.seek(10, 'relative'))}
          >
            +10s
          </button>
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
