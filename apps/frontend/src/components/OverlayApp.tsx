import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import type { IptvBridgeApi, PlayerState } from '@m3udeck/contracts';
import { usePlayerState } from '../hooks/usePlayerState.js';
import { usePlayerViewState } from '../hooks/usePlayerViewState.js';
import { usePlayerShortcuts } from '../hooks/usePlayerShortcuts.js';
import { PlayerControlsBar } from './PlayerControlsBar.js';

// Janela Overlay HUD (PLAYER-OVERLAY-FE): view `?view=overlay` servida pelo
// MESMO bundle da janela principal (o Main cria a janela com fundo
// transparente sobre o viewport do mpv — a janela em si não é click-through).
// Controles em ícones SVG sobre o vídeo, com auto-hide suave: ~2,8 s sem
// movimento (reproduzindo) o HUD some com fade-out deixando 100% do vídeo
// livre; mouse sobre os controles, popover aberto ou mídia pausada seguram o
// HUD visível.
//
// Interações:
// - clique simples na área transparente: play/pause;
// - duplo clique: tela cheia (comando à janela principal);
// - atalhos: Espaço/F/T/←/→/↑/↓/M — F/T/Esc viram comandos à janela
//   principal via `PLAYER_OVERLAY_COMMAND` (a Overlay nunca é ela mesma
//   fullscreen nem dona do teatro).

/** Janela sem movimento (reproduzindo) além disso esconde o HUD com fade. */
const HUD_HIDE_MS = 2800;
/** Janela de duplo clique: um clique vira play/pause só após esse atraso. */
const CLICK_DELAY_MS = 260;

/** Status que mantém a barra do HUD visível mesmo sem mídia ativa. */
function mediaActive(status: PlayerState['status']): boolean {
  return (
    status === 'playing' ||
    status === 'paused' ||
    status === 'buffering' ||
    status === 'loading' ||
    status === 'error' ||
    status === 'ended'
  );
}

export interface OverlayAppProps {
  bridge: IptvBridgeApi;
}

export function OverlayApp({ bridge }: OverlayAppProps) {
  const state = usePlayerState(bridge);
  const viewState = usePlayerViewState(bridge);
  const [actionError, setActionError] = useState<string | null>(null);
  const missingBinary = state?.status === 'missing_binary';

  // Auto-hide do HUD: visível por padrão; some ~2,8 s sem movimento quando
  // reproduzindo; segure por mouse sobre controles, popover aberto ou pausa.
  const [hudVisible, setHudVisible] = useState(true);
  const [interaction, setInteraction] = useState(false);
  // Mouse parado sobre qualquer faixa do HUD (topo ou base — seek, título e
  // controles inclusos): segura o HUD visível mesmo sem movimento (B7).
  const [hudHover, setHudHover] = useState(false);
  // Arraste do seek: o thumb segue o ponteiro durante o arraste e o commit
  // (seek absoluto) só acontece em pointerup/keyup/blur — sem estado de drag
  // o slider controlado pelo positionSec do motor nunca sai da posição do mpv
  // e o motor recebe enxurrada de seeks durante o arraste (B2).
  const [seekDrag, setSeekDrag] = useState<number | null>(null);
  const hideTimer = useRef<number | null>(null);
  const paused = state?.status === 'paused';

  const clearHideTimer = () => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (paused || interaction || hudHover) return;
    hideTimer.current = window.setTimeout(() => setHudVisible(false), HUD_HIDE_MS);
  }, [paused, interaction, hudHover]);

  const showHud = useCallback(() => {
    setHudVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  // Pausa/interação/mouse sobre as faixas seguram o HUD; ao soltar, agenda o
  // esconder.
  useEffect(() => {
    if (paused || interaction || hudHover) {
      clearHideTimer();
      setHudVisible(true);
    } else {
      scheduleHide();
    }
  }, [paused, interaction, hudHover, scheduleHide]);

  useEffect(() => clearHideTimer, []);

  const run = async (fn: () => Promise<void>) => {
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  };

  // Fim do arraste do seek: commita a posição arrastada uma única vez.
  const commitSeek = (value: number) => {
    setSeekDrag(null);
    void run(() => bridge.player.seek(value, 'absolute'));
  };

  // Clique simples alterna play/pause; duplo clique alterna tela cheia.
  // Cliques nos controles (bars) não disparam nada — a área transparente é a
  // única superfície de clique. Com mídia encerrada/idle não há requisição de
  // play na janela Overlay (ela não conhece o item) — o clique não faz nada.
  // `instanceof Element` (e não HTMLElement): os ícones são SVGElement, que não
  // é HTMLElement — checar só HTMLElement deixava o clique no interior do <svg>
  // passar por clique na área transparente e pausar o vídeo (bug 3).
  const clickTimer = useRef<number | null>(null);
  const isOnControls = (target: EventTarget | null) =>
    target instanceof Element && target.closest('[data-hud-controls]') !== null;

  const onRootClick = (event: MouseEvent) => {
    if (isOnControls(event.target)) return;
    if (clickTimer.current !== null) return; // segundo clique → duplo clique
    clickTimer.current = window.setTimeout(() => {
      clickTimer.current = null;
      const status = state?.status ?? 'idle';
      if (status === 'playing') void run(() => bridge.player.pause());
      else if (status === 'paused') void run(() => bridge.player.resume());
    }, CLICK_DELAY_MS);
  };

  const onRootDoubleClick = (event: MouseEvent) => {
    if (isOnControls(event.target)) return;
    if (clickTimer.current !== null) {
      window.clearTimeout(clickTimer.current);
      clickTimer.current = null;
    }
    void bridge.player.sendOverlayCommand?.('toggle-fullscreen');
  };

  usePlayerShortcuts(bridge, state, {
    onToggleTheater: () => {
      void bridge.player.sendOverlayCommand?.('toggle-theater');
    },
    onToggleFullscreen: () => {
      void bridge.player.sendOverlayCommand?.('toggle-fullscreen');
    },
    onExitFullscreen: () => {
      void bridge.player.sendOverlayCommand?.('exit-fullscreen');
    },
  });

  const status = state?.status ?? 'idle';
  // A janela Overlay só existe com mídia ativa (o Main a destrói em
  // idle/missing_binary), então viewState.fullscreen não entra no cálculo.
  const showBars = mediaActive(status);
  const seekable = state?.seekable ?? false;
  const durationSec = state?.durationSec ?? null;
  const bufferedAheadSec = state?.bufferedAheadSec ?? null;
  const positionSec = state?.positionSec ?? 0;
  const canSeek =
    seekable &&
    durationSec != null &&
    durationSec > 0 &&
    status !== 'missing_binary' &&
    status !== 'error';

  // Selo de estado do topo: pausa/buffering/loading/erro/fim; "Ao vivo" para
  // live sem duração.
  let badge: string | null = null;
  if (status === 'paused') badge = 'Pausado';
  else if (status === 'buffering') badge = `Bufferizando… ${state?.bufferingPercent ?? 0}%`;
  else if (status === 'loading') badge = 'Carregando…';
  else if (status === 'error') badge = 'Erro na reprodução';
  else if (status === 'ended') badge = 'Fim da mídia';
  else if (!seekable && durationSec == null && status === 'playing') badge = 'Ao vivo';

  return (
    <div
      className={hudVisible ? 'overlay-root' : 'overlay-root overlay-hud-hidden'}
      data-testid="overlay-root"
      onClick={onRootClick}
      onDoubleClick={onRootDoubleClick}
      onMouseMove={showHud}
    >
      {showBars && (
        <>
          {/* Cabeçalho só com título + selo de estado: o único botão de tela
              cheia vive no rodapé (padrão YouTube/Netflix) — o antigo
              `overlay-exit-btn` duplicava o mesmo ícone no topo (bug 2).
              stopPropagation em clique/duplo clique: a área transparente da
              raiz nunca interpreta clique dentro das faixas do HUD (bug 3). */}
          <header
            className="overlay-top"
            data-hud-controls
            data-testid="overlay-top"
            onMouseEnter={() => setHudHover(true)}
            onMouseLeave={() => setHudHover(false)}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <div className="overlay-title-group">
              <h1 className="overlay-title" data-testid="overlay-title">
                {state?.currentTitle ?? 'Sem mídia'}
              </h1>
              {badge != null && (
                <span className="overlay-badge" data-testid="overlay-badge">
                  {badge}
                </span>
              )}
            </div>
          </header>

          <footer
            className="overlay-bottom"
            data-hud-controls
            data-testid="overlay-bottom"
            onMouseEnter={() => setHudHover(true)}
            onMouseLeave={() => setHudHover(false)}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {canSeek && (
              <div className="overlay-seek-row" data-testid="overlay-seek">
                <div className="overlay-seek-track">
                  {bufferedAheadSec != null && durationSec != null && (
                    <span
                      className="seek-buffer-band"
                      data-testid="overlay-seek-buffer-band"
                      aria-hidden="true"
                      style={{
                        left: `${(positionSec / durationSec) * 100}%`,
                        width: `${Math.min(
                          100 - (positionSec / durationSec) * 100,
                          (bufferedAheadSec / durationSec) * 100,
                        )}%`,
                      }}
                    />
                  )}
                  <input
                    type="range"
                    className="overlay-seek-slider"
                    min={0}
                    max={durationSec}
                    step={1}
                    value={Math.min(seekDrag ?? positionSec, durationSec)}
                    data-testid="overlay-seek-slider"
                    aria-label="Posição"
                    onChange={(e) => setSeekDrag(Number(e.target.value))}
                    onPointerUp={() => {
                      if (seekDrag !== null) commitSeek(seekDrag);
                    }}
                    onKeyUp={() => {
                      if (seekDrag !== null) commitSeek(seekDrag);
                    }}
                    onBlur={() => {
                      if (seekDrag !== null) commitSeek(seekDrag);
                    }}
                  />
                </div>
              </div>
            )}
            <PlayerControlsBar
              bridge={bridge}
              state={state}
              selected={null}
              missingBinary={missingBinary}
              showSkipButtons={seekable && status !== 'missing_binary' && status !== 'error'}
              canFullscreen
              isFullscreen={viewState.fullscreen}
              theater={viewState.theater}
              onToggleTheater={() => {
                void bridge.player.sendOverlayCommand?.('toggle-theater');
              }}
              onToggleFullscreen={() => {
                void bridge.player.sendOverlayCommand?.('toggle-fullscreen');
              }}
              onPlay={() => {}}
              run={run}
              idPrefix="overlay-"
              variant="overlay"
              showClock
              playEnabled={mediaActive(status) && status !== 'ended'}
              onInteractionChange={setInteraction}
            />
            {actionError != null && (
              <p className="overlay-action-error" role="alert">
                {actionError}
              </p>
            )}
          </footer>
        </>
      )}
    </div>
  );
}
