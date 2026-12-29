import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  EngineDiagnostics,
  IptvBridgeApi,
  MediaItem,
  MediaTrack,
  PlayMediaRequest,
  PlayerState,
  PlayerStatus,
} from '@m3udeck/contracts';
import { usePlayerViewport } from '../hooks/usePlayerViewport.js';
import { playRequestFor } from '../lib/playRequest.js';
import { buildDiagnosticReport, deriveStreamErrorReason } from '../lib/streamError.js';

/** Máximo de tentativas de reconexão ao vivo (espelha RECONNECT_MAX_ATTEMPTS do backend). */
const RECONNECT_MAX_ATTEMPTS = 3;

/** Auto-hide do HUD de tela cheia: some após este período sem movimento do mouse. */
const HUD_AUTO_HIDE_MS = 3000;

/** Rótulos legíveis (PT-BR) dos estados do contrato — nunca exibir códigos crus. */
const STATUS_LABELS: Record<PlayerStatus, string> = {
  idle: 'Pronto',
  loading: 'Carregando…',
  buffering: 'Bufferizando…',
  playing: 'Reproduzindo',
  paused: 'Pausado',
  ended: 'Finalizado',
  error: 'Erro',
  missing_binary: 'Motor não configurado',
};

interface PlayerPanelProps {
  bridge: IptvBridgeApi;
  selected: MediaItem | null;
  state: PlayerState | null;
  diagnostics: EngineDiagnostics | null;
  onDiagnostics: (diagnostics: EngineDiagnostics) => void;
  /** Modo Teatro: o vídeo ocupa a área principal (catálogo/sidebar recolhidos). */
  theater?: boolean;
  onToggleTheater?: () => void;
  /** Sinal de reprodução em 1 ação (duplo clique/Enter/▶) disparado pelo App. */
  playSignal?: { item: MediaItem; nonce: number } | null;
  /** O App registra aqui o toggle de tela cheia para o atalho global F. */
  fullscreenToggleRef?: RefObject<(() => void) | null>;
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

/**
 * Faixa do trecho já pré-carregado sobre a barra de seek: posição atual +
 * `bufferedAheadSec` proporcionais à duração (contrato Marco 5, Ponto B).
 * `null` quando não há duração, sem dado de buffer ou sem largura visível.
 */
function bufferBandStyle(
  positionSec: number,
  bufferedAheadSec: number | null | undefined,
  durationSec: number | null | undefined,
): { left: string; width: string } | null {
  if (durationSec == null || durationSec <= 0) return null;
  if (bufferedAheadSec == null || bufferedAheadSec <= 0) return null;
  const left = Math.min(100, Math.max(0, (positionSec / durationSec) * 100));
  const width = Math.min(100 - left, Math.max(0, (bufferedAheadSec / durationSec) * 100));
  if (width <= 0) return null;
  return { left: `${left}%`, width: `${width}%` };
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
  theater = false,
  onToggleTheater = () => {},
  playSignal = null,
  fullscreenToggleRef,
}: PlayerPanelProps) {
  // Erros de ação (play/pause/seek/volume/tela cheia) aparecem junto dos
  // controles; erros do fluxo do binário aparecem dentro do aviso guiado.
  const [actionError, setActionError] = useState<string | null>(null);
  const [binaryError, setBinaryError] = useState<string | null>(null);
  const [binaryPathInput, setBinaryPathInput] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Valor local do seek durante o arraste: evita que o slider brigue com o
  // positionSec vindo do estado até o usuário soltar (commit no release).
  const [seekDrag, setSeekDrag] = useState<number | null>(null);
  // Valor local do volume durante o arraste: o motor só recebe o valor no
  // commit (release/keyup/blur), sem bombardear o IPC a cada pixel.
  const [volumeDrag, setVolumeDrag] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // Container dedicado da tela cheia: viewport + HUD dockado. O requestFullscreen
  // é chamado sobre o stage (a janela owned do mpv fica sempre acima do
  // renderer — restrição Win32 — então o HUD nunca é overlay sobre o vídeo).
  const stageRef = useRef<HTMLDivElement | null>(null);
  // HUD de tela cheia: visível por padrão; auto-hide após 3s sem movimento do
  // mouse (permanece visível com o mouse sobre as faixas, foco dentro do
  // stage ou mídia pausada).
  const [hudVisible, setHudVisible] = useState(true);
  const mouseOverHudRef = useRef(false);
  const focusInStageRef = useRef(false);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isPausedRef = useRef(false);
  // Última requisição de play em estrutura: o retry a repete.
  const [lastRequest, setLastRequest] = useState<PlayMediaRequest | null>(null);

  const missingBinary =
    (diagnostics != null && !diagnostics.available) || state?.status === 'missing_binary';
  // Erro do fluxo do binário não sobrevive à troca de missingBinary: quando o
  // aviso some (motor destravado), o erro antigo não reaparece na próxima
  // abertura; enquanto o aviso existe, o erro fica visível junto da ação.
  const prevMissingBinary = useRef(missingBinary);
  useEffect(() => {
    if (prevMissingBinary.current && !missingBinary) setBinaryError(null);
    prevMissingBinary.current = missingBinary;
  }, [missingBinary]);
  // O contrato (packages/contracts/src/player.ts) reporta o motivo estruturado
  // da verificação do binário: 'invalid_binary' quando o caminho configurado
  // existe mas não é um mpv válido. O aviso ramifica o texto por esse status.
  const invalidBinary = diagnostics?.status === 'invalid_binary';

  const status = state?.status ?? 'idle';
  const isPlaying = status === 'playing';
  const isPaused = status === 'paused';
  isPausedRef.current = isPaused;
  // `seekable` é a verdade do contrato; o fallback por duração cobre snapshots
  // antigos (retrocompatibilidade). seekable === false → selo "Ao vivo".
  const seekEnabled = state?.seekable ?? (state?.durationSec != null && state.durationSec > 0);
  const mediaActive = status !== 'idle' && status !== 'missing_binary';
  // Viewport vazia: sem mídia tocando, a caixa do player mostra o placeholder
  // amigável e o motor recebe visible: false (a janela nativa não cobre o texto).
  const viewportEmpty = status === 'idle' || status === 'missing_binary' || status === 'error';
  // A viewport força o reenvio das bounds quando o motor destrava/trava
  // (missing_binary): bounds rejeitadas não podem ficar presas no dedupe.
  usePlayerViewport(
    bridge,
    viewportRef,
    missingBinary ? 'blocked' : viewportEmpty ? 'empty' : 'ready',
    !viewportEmpty,
  );

  const run = useCallback(async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
    if (!fullscreenToggleRef) return;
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
    setBinaryError(null);
    try {
      const path = await bridge.player.pickBinaryPath();
      if (path) {
        // Escolher o mpv.exe já re-diagnostica: setBinaryPath devolve o
        // diagnóstico completo, sem passo redundante de confirmação.
        const next = await bridge.player.setBinaryPath(path);
        onDiagnostics(next);
      }
    } catch (err) {
      setBinaryError(err instanceof Error ? err.message : String(err));
    }
  };

  const reDiagnose = () => {
    setBinaryError(null);
    bridge.player
      .getDiagnostics()
      .then(onDiagnostics)
      .catch((err: unknown) => setBinaryError(err instanceof Error ? err.message : String(err)));
  };

  const useManualPath = () => {
    const path = binaryPathInput.trim();
    if (!path) return;
    // Validação leve: o caminho deve apontar para o executável (terminado em
    // .exe) e não pode começar com "-" (evita argument injection no mpv).
    if (path.startsWith('-') || !path.toLowerCase().endsWith('.exe')) {
      setBinaryError('Caminho inválido: informe o mpv.exe (terminado em .exe, sem iniciar com "-").');
      return;
    }
    setBinaryError(null);
    bridge.player
      .setBinaryPath(path)
      .then((next) => {
        onDiagnostics(next);
        setBinaryPathInput('');
      })
      .catch((err: unknown) => setBinaryError(err instanceof Error ? err.message : String(err)));
  };

  // Restore automático: setBinaryPath(null) limpa o override do usuário e
  // reexecuta a descoberta (configurada → empacotada → PATH).
  const restoreAuto = () => {
    setBinaryError(null);
    bridge.player
      .setBinaryPath(null)
      .then((next) => {
        onDiagnostics(next);
        setBinaryPathInput('');
      })
      .catch((err: unknown) => setBinaryError(err instanceof Error ? err.message : String(err)));
  };

  // Commit do seek só no release do arraste (pointerup/keyup/blur): durante o
  // arraste apenas o valor local muda, sem inundar o IPC. O valor local é
  // liberado após o seek confirmar, evitando o piscar de volta para a
  // posição antiga antes do novo snapshot chegar.
  const commitSeek = (value: number): void => {
    void run(() => bridge.player.seek(value)).then(() => setSeekDrag(null));
  };

  // Commit do volume no release do arraste: o motor só recebe o valor final,
  // com feedback local se o motor recusar (erro junto dos controles).
  const commitVolume = (value: number): void => {
    void run(() => bridge.player.setVolume(value)).then(() => setVolumeDrag(null));
  };

  // Fullscreen: o contrato não expõe canal IPC dedicado, então a UI usa a
  // Fullscreen API do renderer sobre o player-stage (viewport + HUD dockado);
  // os bounds seguem sincronizados via setViewport e o motor reposiciona a
  // janela — o ResizeObserver da viewport ajusta o HWND do mpv sem conflito
  // de Z-order (a janela owned fica sempre acima do renderer).
  useEffect(() => {
    const onChange = (): void => {
      setIsFullscreen(document.fullscreenElement === stageRef.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = () => {
    const element = stageRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      const request = element.requestFullscreen?.();
      if (request) void request.catch(() => undefined);
    }
  };

  // Auto-hide do HUD: agenda o esconder após HUD_AUTO_HIDE_MS sem movimento
  // do mouse. Mouse sobre as faixas, foco dentro do stage (focus-within) ou
  // mídia pausada seguram o HUD visível; movimento do mouse ou tecla no
  // stage reagenda e volta a mostrar as faixas. O pass-through de mousemove
  // e duplo clique sobre o vídeo para o DOM do renderer é responsabilidade
  // do card de engine t_411f6481 (setIgnoreMouseEvents na janela owned).
  const cancelHudHide = useCallback(() => {
    if (hideTimerRef.current != null) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);
  const scheduleHudHide = useCallback(() => {
    cancelHudHide();
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = null;
      if (!mouseOverHudRef.current && !focusInStageRef.current && !isPausedRef.current) {
        setHudVisible(false);
      }
    }, HUD_AUTO_HIDE_MS);
  }, [cancelHudHide]);

  const onStageMouseMove = () => {
    setHudVisible(true);
    scheduleHudHide();
  };
  // Teclado: qualquer tecla no stage revela o HUD e reinicia o auto-hide.
  const onStageKeyDown = () => {
    setHudVisible(true);
    scheduleHudHide();
  };
  // focus-within: foco dentro do stage (ex.: tabulando nos controles do HUD)
  // segura o HUD visível; ao sair do foco o auto-hide volta a contar.
  const onStageFocus = () => {
    focusInStageRef.current = true;
    setHudVisible(true);
    cancelHudHide();
  };
  const onStageBlur = () => {
    focusInStageRef.current = false;
    scheduleHudHide();
  };
  const onHudMouseEnter = () => {
    mouseOverHudRef.current = true;
    cancelHudHide();
  };
  const onHudMouseLeave = () => {
    mouseOverHudRef.current = false;
    scheduleHudHide();
  };
  // Duplo clique no vídeo alterna a tela cheia (além de Esc e do botão).
  const onViewportDoubleClick = () => {
    if (!canFullscreen) return;
    toggleFullscreen();
  };

  // Ciclo de vida do HUD na tela cheia: entrar volta as faixas visíveis e
  // agenda o auto-hide; sair limpa o timer pendente.
  useEffect(() => {
    if (!isFullscreen) {
      cancelHudHide();
      mouseOverHudRef.current = false;
      focusInStageRef.current = false;
      return;
    }
    setHudVisible(true);
    scheduleHudHide();
    return cancelHudHide;
  }, [isFullscreen, cancelHudHide, scheduleHudHide]);

  // Mídia pausada segura o HUD visível; ao retomar, o auto-hide recomeça a
  // contar a partir de agora.
  useEffect(() => {
    if (!isFullscreen) return;
    if (isPaused) {
      cancelHudHide();
      setHudVisible(true);
    } else {
      scheduleHudHide();
    }
  }, [isPaused, isFullscreen, cancelHudHide, scheduleHudHide]);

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
  // Relógio oculto sem mídia ativa (idle/missing_binary/error) e em live sem
  // duração (!seekEnabled): "0:00" parado não é informação útil.
  const showClock =
    status !== 'idle' &&
    status !== 'missing_binary' &&
    status !== 'error' &&
    (seekEnabled || state?.durationSec != null);
  // Tela cheia só com mídia ativa: sem nada tocando não há o que ampliar.
  const canFullscreen = mediaActive && status !== 'error' && status !== 'ended';
  // Feedback de pré/re-buffer (Marco 5, Ponto B): o selo mostra o percentual
  // sempre que bufferingPercent estiver presente e > 0, independente do
  // status — pré-buffer em 'loading' também mostra o número (decisão do
  // tech-lead na revisão rodada 1).
  const bufferingPercent = state?.bufferingPercent ?? null;
  const statusText =
    bufferingPercent != null && bufferingPercent > 0
      ? `Bufferizando… ${Math.round(bufferingPercent)}%`
      : STATUS_LABELS[status];
  // Faixa do trecho já pré-carregado na barra de seek (posição + bufferedAheadSec).
  const bufferStyle = bufferBandStyle(
    state?.positionSec ?? 0,
    state?.bufferedAheadSec ?? null,
    state?.durationSec ?? null,
  );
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

      {/* Player stage: container dedicado da viewport + HUD de tela cheia.
          O mpv é uma janela owned sempre acima do renderer (restrição Win32),
          então o HUD é dockado em faixas acima/abaixo do vídeo — nunca overlay
          sobre ele. Com o HUD oculto as faixas saem do fluxo e o vídeo ocupa
          100% do stage. O requestFullscreen() é chamado sobre o stage; o
          ResizeObserver da viewport continua sincronizando as bounds do mpv.
          Sem mídia tocando, o placeholder amigável aparece dentro da caixa e
          o motor recebe visible: false para não cobrir o texto. */}
      <div
        className={`player-stage${isFullscreen ? ' fullscreen' : ''}`}
        data-testid="player-stage"
        ref={stageRef}
        onMouseMove={onStageMouseMove}
        onKeyDown={onStageKeyDown}
        onFocus={onStageFocus}
        onBlur={onStageBlur}
      >
        {isFullscreen && hudVisible ? (
          <div
            className="player-stage-hud player-stage-hud-top"
            data-testid="hud-top"
            onMouseEnter={onHudMouseEnter}
            onMouseLeave={onHudMouseLeave}
          >
            <span className="hud-title" data-testid="hud-title">
              {state?.currentTitle ?? selected?.title ?? ''}
            </span>
            <span className="hud-status-group">
              <span className={`player-status-badge status-${status}`} data-testid="hud-status">
                {statusText}
              </span>
              {showLiveBadge ? (
                <span className="player-live" data-testid="hud-live">
                  Ao vivo
                </span>
              ) : null}
            </span>
            {showClock ? (
              <span className="player-time" data-testid="hud-clock">
                {formatSeconds(state?.positionSec ?? 0)}
                {state?.durationSec != null ? ` / ${formatSeconds(state.durationSec)}` : ''}
              </span>
            ) : null}
          </div>
        ) : null}
        <div
          className="player-viewport"
          data-testid="player-viewport"
          ref={viewportRef}
          aria-label="Viewport do player"
          onDoubleClick={onViewportDoubleClick}
        >
          {viewportEmpty ? (
            <p className="player-viewport-placeholder" data-testid="viewport-placeholder">
              Selecione um item no catálogo — duplo clique ou Enter para reproduzir
            </p>
          ) : null}
        </div>
        {isFullscreen && hudVisible ? (
          <div
            className="player-stage-hud player-stage-hud-bottom"
            data-testid="hud-bottom"
            onMouseEnter={onHudMouseEnter}
            onMouseLeave={onHudMouseLeave}
          >
            {showSeekBar ? (
              <span className="seek-track hud-seek-track">
                {bufferStyle != null ? (
                  <span
                    className="seek-buffer-band"
                    data-testid="hud-seek-buffer-band"
                    style={bufferStyle}
                    aria-hidden="true"
                  />
                ) : null}
                <input
                  type="range"
                  min={0}
                  max={state?.durationSec ?? 0}
                  step={1}
                  data-testid="hud-seek-slider"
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
              </span>
            ) : null}
            {showSeekControls ? (
              <>
                <button
                  type="button"
                  data-testid="hud-seek-back-btn"
                  aria-label="Voltar 10 segundos"
                  onClick={() => void run(() => bridge.player.seek(-10, 'relative'))}
                >
                  −10s
                </button>
                <button
                  type="button"
                  data-testid="hud-seek-forward-btn"
                  aria-label="Avançar 10 segundos"
                  onClick={() => void run(() => bridge.player.seek(10, 'relative'))}
                >
                  +10s
                </button>
              </>
            ) : null}
            <button
              type="button"
              data-testid="hud-play-btn"
              disabled={!isPlaying && !isPaused}
              onClick={() => void run(() => (isPaused ? bridge.player.resume() : bridge.player.pause()))}
            >
              {isPaused ? 'Retomar' : 'Pausar'}
            </button>
            <label className="field hud-volume-field">
              <span>Volume</span>
              <input
                type="range"
                min={0}
                max={100}
                data-testid="hud-volume-slider"
                aria-label="Volume"
                value={volumeDrag ?? state?.volume ?? 80}
                onChange={(event) => setVolumeDrag(Number(event.target.value))}
                onPointerUp={() => {
                  if (volumeDrag != null) commitVolume(volumeDrag);
                }}
                onKeyUp={() => {
                  if (volumeDrag != null) commitVolume(volumeDrag);
                }}
                onBlur={() => {
                  if (volumeDrag != null) commitVolume(volumeDrag);
                }}
              />
            </label>
            <label className="field checkbox-field">
              <input
                type="checkbox"
                data-testid="hud-mute-toggle"
                aria-label="Mudo"
                checked={state?.muted ?? false}
                onChange={(event) => void run(() => bridge.player.setMuted(event.target.checked))}
              />
              <span>Mudo</span>
            </label>
            {audioTracks.length > 0 ? (
              <label className="field">
                <span>Áudio</span>
                <select
                  data-testid="hud-audio-select"
                  aria-label="Faixa de áudio"
                  value={selectedAudioId != null ? String(selectedAudioId) : ''}
                  onChange={(event) =>
                    void run(() =>
                      bridge.player.selectTrack(
                        'audio',
                        event.target.value === '' ? null : Number(event.target.value),
                      ),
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
                  data-testid="hud-sub-select"
                  aria-label="Faixa de legenda"
                  value={selectedSubId != null ? String(selectedSubId) : ''}
                  onChange={(event) =>
                    void run(() =>
                      bridge.player.selectTrack(
                        'sub',
                        event.target.value === '' ? null : Number(event.target.value),
                      ),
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
            <button
              type="button"
              className="hud-exit-btn"
              data-testid="hud-exit-btn"
              onClick={toggleFullscreen}
            >
              Sair da tela cheia
            </button>
          </div>
        ) : null}
      </div>

      {missingBinary ? (
        <div className="player-warning" data-testid="missing-binary-warning" role="alert">
          {invalidBinary ? (
            <p data-testid="invalid-binary-message">
              Binário configurado inválido:{' '}
              <code>{diagnostics?.configuredPath ?? diagnostics?.binaryPath ?? 'caminho informado'}</code>{' '}
              não é um executável <code>mpv</code> válido.
              {diagnostics?.errorMessage != null ? <> Motivo: {diagnostics.errorMessage}</> : null}
            </p>
          ) : (
            <p>
              Motor <code>mpv</code> não encontrado. Escolha o executável <code>mpv.exe</code> ou
              informe o caminho manualmente — ao escolher, o motor é re-diagnosticado
              automaticamente.
            </p>
          )}
          {invalidBinary ? null : (
            <p className="player-warning-download">
              Sem binário empacotado? Baixe o mpv oficial para Windows em{' '}
              {/* URL como texto copiável (não link): o backend ainda não tem
                  setWindowOpenHandler e uma janela nova herdaria o preload,
                  expondo a bridge iptvApi à origem remota. Quando o
                  tech-lead adicionar o handler (shell.openExternal só https:),
                  este texto pode voltar a ser link clicável. */}
              <code data-testid="mpv-download-url">https://mpv.io/installation</code>.
            </p>
          )}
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
            </p>
          ) : null}
          <div className="player-warning-actions">
            <button type="button" data-testid="pick-binary-btn" onClick={() => void chooseBinary()}>
              Escolher mpv.exe…
            </button>
            <button
              type="button"
              className="secondary"
              data-testid="re-diagnose-btn"
              onClick={reDiagnose}
            >
              Verificar novamente
            </button>
            {invalidBinary ? (
              <button type="button" data-testid="restore-auto-warning-btn" onClick={restoreAuto}>
                Restaurar detecção automática
              </button>
            ) : null}
          </div>
          {binaryError != null ? (
            <p className="player-error player-binary-error" data-testid="player-binary-error" role="alert">
              {binaryError}
            </p>
          ) : null}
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
        <>
          <div className="player-engine-source" data-testid="engine-source">
            <span>
              Binário: <code>{diagnostics.configuredPath}</code> (configurado pelo usuário)
            </span>
            <button type="button" data-testid="restore-auto-btn" onClick={restoreAuto}>
              Restaurar detecção automática
            </button>
          </div>
          {/* Erro do restore automático junto da ação: com o motor saudável o
              aviso missing_binary não existe, então o erro não pode sumir. */}
          {!missingBinary && binaryError != null ? (
            <p
              className="player-error player-binary-error"
              data-testid="player-binary-error"
              role="alert"
            >
              {binaryError}
            </p>
          ) : null}
        </>
      ) : null}

      {/* HUD: bloco único com tudo que compõe a barra de controles — status,
          reconexão, erro, seek, controles, erros de ação, faixas e volume.
          No Modo Teatro o CSS reposiciona este bloco logo abaixo do viewport
          e o compacta/centraliza (não estica botões/volume em ultrawide). */}
      <div className="player-hud" data-testid="player-hud">
      {/* Barra de estado: rótulo PT-BR + selo "Ao vivo" na região viva
          (role=status/aria-live anuncia só as mudanças de estado). O relógio
          fica FORA da região — o motor emite a cada segundo inteiro e
          aria-atomic anunciaria "1:23 / 45:00" a cada tick. O wrapper flex
          preserva a mesma linha visual. */}
      <div className="player-status-row" data-testid="player-status-row">
        <div className="player-status" data-testid="player-status-bar" role="status" aria-live="polite">
          <span className={`player-status-badge status-${status}`} data-testid="player-status">
            {statusText}
          </span>
          {showLiveBadge ? (
            <span className="player-live" data-testid="player-live">
              Ao vivo
            </span>
          ) : null}
        </div>
        {showClock ? (
          <span className="player-time" data-testid="player-time">
            {formatSeconds(state?.positionSec ?? 0)}
            {state?.durationSec != null ? ` / ${formatSeconds(state.durationSec)}` : ''}
          </span>
        ) : null}
      </div>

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
            <span className="seek-track">
              {bufferStyle != null ? (
                <span
                  className="seek-buffer-band"
                  data-testid="seek-buffer-band"
                  style={bufferStyle}
                  aria-hidden="true"
                />
              ) : null}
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
            </span>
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

      <div className="player-controls" data-testid="player-controls">
        <button
          type="button"
          data-testid="play-btn"
          disabled={!selected || missingBinary}
          onClick={play}
        >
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
          disabled={!canFullscreen}
          aria-pressed={isFullscreen}
          aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
          onClick={toggleFullscreen}
        >
          {isFullscreen ? 'Sair' : 'Tela cheia'}
        </button>
      </div>

      {/* Erros de ação (play/pause/seek/volume) ficam logo abaixo dos
          controles — nunca no rodapé fora da tela. */}
      {actionError != null ? (
        <p className="player-error player-action-error" data-testid="player-action-error" role="alert">
          {actionError}
        </p>
      ) : null}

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
            value={volumeDrag ?? state?.volume ?? 80}
            onChange={(event) => setVolumeDrag(Number(event.target.value))}
            onPointerUp={() => {
              if (volumeDrag != null) commitVolume(volumeDrag);
            }}
            onKeyUp={() => {
              if (volumeDrag != null) commitVolume(volumeDrag);
            }}
            onBlur={() => {
              if (volumeDrag != null) commitVolume(volumeDrag);
            }}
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
      </div>
    </aside>
  );
}
