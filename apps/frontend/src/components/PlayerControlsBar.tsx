import { useEffect, useRef, useState } from 'react';
import type { IptvBridgeApi, MediaItem, MediaTrack, MediaTrackType, PlayerState } from '@m3udeck/contracts';
import {
  FullscreenExitIcon,
  FullscreenIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
  StopIcon,
  SubtitlesIcon,
  TheaterCollapseIcon,
  TheaterExpandIcon,
  VolumeIcon,
} from './icons.js';

// Barra de controles unificada do player (FE-PLAYER-ICONS + PLAYER-OVERLAY-FE):
// mesmo conjunto de controles no painel lateral e na janela Overlay sobre o
// vídeo, com duas variantes visuais.
//
// Grupo esquerdo: play/pause unificado (ícone dinâmico), voltar/avançar 10 s
// (apenas quando seekable), parar (■) e volume + mudo.
// Grupo direito: relógio (somente overlay), botão de faixas (áudio/legendas),
// teatro e tela cheia.
//
// Variantes:
// - 'panel' (padrão): barra do painel lateral/teatro. Slider de volume
//   compacto ao lado do botão de mudo; menu de faixas como popover absoluto
//   abrindo para BAIXO (dentro do painel, nunca cobre o vídeo).
// - 'overlay': barra da janela Overlay sobre o vídeo. Slider de volume
//   vertical em popover abrindo para CIMA sobre o vídeo; menu de faixas em
//   popover escuro abrindo para CIMA; relógio posição/duração visível.
//
// O componente está presente em pontos diferentes do DOM conforme a view, então
// todo data-testid recebe o prefixo `idPrefix` ('' no painel, prefixo próprio
// na Overlay) para não colidir.

export interface PlayerControlsBarProps {
  bridge: IptvBridgeApi;
  /** Snapshot do motor; `null` antes do primeiro snapshot (controles em idle). */
  state: PlayerState | null;
  selected: MediaItem | null;
  missingBinary: boolean;
  /** ±10 s visíveis apenas quando seekable (mídia ativa sem erro). */
  showSkipButtons: boolean;
  canFullscreen: boolean;
  isFullscreen: boolean;
  theater: boolean;
  onToggleTheater: () => void;
  onToggleFullscreen: () => void;
  /** Reproduz o item selecionado (idle/ended/error); o painel dona lastRequest. */
  onPlay: () => void;
  /** Executa uma ação do bridge com erro visível junto dos controles. */
  run: (fn: () => Promise<void>) => Promise<void>;
  /** Prefixo dos data-testids ('' no painel). */
  idPrefix?: string;
  /** Variante visual: 'panel' (lateral/teatro) ou 'overlay' (sobre o vídeo). */
  variant?: 'panel' | 'overlay';
  /** Overlay: mostra o relógio posição/duração no grupo direito. */
  showClock?: boolean;
  /**
   * Habilita o botão play/pause. No painel (padrão true) o botão só desabilita
   * com loading/buffering/binário ausente; na Overlay a mídia pode estar
   * encerrada/idle (sem requisição de play disponível) — o app passa false e
   * o botão fica desabilitado até a mídia voltar.
   */
  playEnabled?: boolean;
  /**
   * Overlay: informa quando o mouse está sobre a barra, o foco está dentro ou
   * um popover está aberto — o auto-hide do HUD permanece visível enquanto
   * `active` for verdadeiro.
   */
  onInteractionChange?: (active: boolean) => void;
}

/** Nível do ícone de volume a partir de muted/volume (0..100). */
function volumeLevel(muted: boolean, volume: number): 'muted' | 'low' | 'medium' | 'high' {
  if (muted || volume <= 0) return 'muted';
  if (volume <= 33) return 'low';
  if (volume <= 66) return 'medium';
  return 'high';
}

function trackLabel(track: MediaTrack): string {
  const title = track.title?.trim() || 'Faixa';
  return track.lang ? `${title} (${track.lang})` : title;
}

/** Formata segundos como m:ss ou h:mm:ss (relógio do overlay). */
function formatClockSeconds(value: number): string {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function PlayerControlsBar({
  bridge,
  state,
  selected,
  missingBinary,
  showSkipButtons,
  canFullscreen,
  isFullscreen,
  theater,
  onToggleTheater,
  onToggleFullscreen,
  onPlay,
  run,
  idPrefix = '',
  variant = 'panel',
  showClock = false,
  playEnabled = true,
  onInteractionChange,
}: PlayerControlsBarProps) {
  const p = idPrefix;
  const overlay = variant === 'overlay';
  const status = state?.status ?? 'idle';
  const volume = state?.volume ?? 80;
  const muted = state?.muted ?? false;
  const tracks = state?.tracks ?? [];
  const isPlaying = status === 'playing';
  const isPaused = status === 'paused';

  // Volume com controle local durante o arraste: só chama setVolume no commit
  // (release/keyup/blur), nunca a cada pixel.
  const [volumeDrag, setVolumeDrag] = useState<number | null>(null);
  const commitVolume = () => {
    if (volumeDrag == null) return;
    const value = volumeDrag;
    // O valor local só é liberado depois do commit confirmar (mesmo padrão do
    // commitSeek do painel): soltar antes faria o slider piscar de volta para
    // o valor antigo até o novo snapshot chegar.
    void run(() => bridge.player.setVolume(value)).then(() => setVolumeDrag(null));
  };

  // Menu de faixas: fecha no Escape e no clique fora.
  const [tracksOpen, setTracksOpen] = useState(false);
  const tracksWrapRef = useRef<HTMLSpanElement>(null);
  const tracksMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!tracksOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTracksOpen(false);
    };
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (tracksWrapRef.current?.contains(target)) return;
      if (tracksMenuRef.current?.contains(target)) return;
      setTracksOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [tracksOpen]);

  const audioTracks = tracks.filter((t) => t.type === 'audio');
  const subTracks = tracks.filter((t) => t.type === 'sub');
  const hasTracks = audioTracks.length > 0 || subTracks.length > 0;
  const selectedAudioId = audioTracks.find((t) => t.selected)?.id ?? null;
  const selectedSubId = subTracks.find((t) => t.selected)?.id ?? null;

  // Se as faixas somem (ex.: Parar), o menu fecha junto — sem isso ele
  // reabriria sozinho na próxima mídia.
  useEffect(() => {
    if (!hasTracks && tracksOpen) setTracksOpen(false);
  }, [hasTracks, tracksOpen]);

  // Hover no grupo de volume (overlay): o popover vertical abre por CSS
  // (:hover/:focus-within), mas o auto-hide precisa saber que está ativo.
  const [volumeHover, setVolumeHover] = useState(false);

  // Interação ativa (mouse sobre a barra, foco de teclado dentro ou popover
  // aberto) segura o HUD visível no auto-hide da Overlay.
  const [barHovered, setBarHovered] = useState(false);
  const [barFocused, setBarFocused] = useState(false);
  // Chromium/Windows focam o <button> no clique: contar esse foco como
  // interação travaria o auto-hide após qualquer clique em um controle (B5).
  // Só o foco de teclado segura o HUD — o foco de ponteiro é descartado no
  // próprio evento de foco (a flag é marcada no pointerdown do clique).
  const pointerFocus = useRef(false);
  useEffect(() => {
    onInteractionChange?.(barHovered || barFocused || tracksOpen || volumeHover);
  }, [barHovered, barFocused, tracksOpen, volumeHover, onInteractionChange]);

  const playDisabled =
    !playEnabled ||
    (variant === 'panel' && !selected) ||
    missingBinary ||
    status === 'loading' ||
    status === 'buffering';
  const playLabel = isPlaying
    ? 'Pausar (Espaço)'
    : isPaused
      ? 'Retomar (Espaço)'
      : 'Reproduzir';
  const stopDisabled = status === 'idle' || missingBinary;
  const volumeShown = volumeDrag ?? volume;

  // Relógio do overlay: oculto sem mídia ativa e em canal não-seekable
  // (!seekable — AO VIVO sem DVR): "0:00" parado não é informação útil
  // (bug 5). Duração sozinha não basta: live com duração reportada mas sem
  // seek também não tem relógio.
  const clockVisible =
    overlay &&
    showClock &&
    status !== 'idle' &&
    status !== 'missing_binary' &&
    status !== 'error' &&
    (state?.seekable ?? false);

  const selectTrack = (type: MediaTrackType, id: number | null) => {
    setTracksOpen(false);
    void run(() => bridge.player.selectTrack(type, id));
  };

  const menuContent = (
    <>
      {audioTracks.length > 0 && (
        <>
          <p className="tracks-menu-heading">Áudio</p>
          {selectedAudioId == null && (
            <button
              type="button"
              role="menuitem"
              aria-pressed
              data-testid={`${p}audio-track-option-none`}
              onClick={() => selectTrack('audio', null)}
            >
              Sem faixa
            </button>
          )}
          {audioTracks.map((t) => (
            <button
              key={t.id}
              type="button"
              role="menuitem"
              aria-pressed={t.selected}
              data-testid={`${p}audio-track-option-${t.id}`}
              onClick={() => selectTrack('audio', t.id)}
            >
              {trackLabel(t)}
            </button>
          ))}
        </>
      )}
      <p className="tracks-menu-heading">Legendas</p>
      <button
        type="button"
        role="menuitem"
        aria-pressed={selectedSubId == null}
        data-testid={`${p}sub-track-option-none`}
        onClick={() => selectTrack('sub', null)}
      >
        Desligadas
      </button>
      {subTracks.map((t) => (
        <button
          key={t.id}
          type="button"
          role="menuitem"
          aria-pressed={t.selected}
          data-testid={`${p}sub-track-option-${t.id}`}
          onClick={() => selectTrack('sub', t.id)}
        >
          {trackLabel(t)}
        </button>
      ))}
    </>
  );

  const volumeSlider = (
    <input
      type="range"
      min={0}
      max={100}
      step={1}
      value={volumeShown}
      data-testid={`${p}volume-slider`}
      aria-label="Volume"
      title="Volume"
      onChange={(e) => setVolumeDrag(Number(e.target.value))}
      onPointerUp={commitVolume}
      onKeyUp={commitVolume}
      onBlur={commitVolume}
    />
  );

  return (
    <div
      className={overlay ? 'player-controls player-controls-overlay' : 'player-controls'}
      data-testid={`${p}player-controls`}
      onMouseEnter={() => setBarHovered(true)}
      onMouseLeave={() => setBarHovered(false)}
      onPointerDown={() => {
        pointerFocus.current = true;
      }}
      onPointerUp={() => {
        pointerFocus.current = false;
      }}
      onFocus={() => {
        if (pointerFocus.current) {
          pointerFocus.current = false;
          return;
        }
        setBarFocused(true);
      }}
      onBlur={() => setBarFocused(false)}
    >
      <div className="controls-group controls-left">
        <button
          type="button"
          className="icon-btn icon-btn-play"
          data-testid={`${p}play-btn`}
          onClick={() => {
            if (isPlaying) void run(() => bridge.player.pause());
            else if (isPaused) void run(() => bridge.player.resume());
            else onPlay();
          }}
          disabled={playDisabled}
          aria-label={playLabel}
          title={playLabel}
        >
          {isPlaying ? <PauseIcon /> : <PlayIcon />}
        </button>
        {showSkipButtons && (
          <>
            <button
              type="button"
              className="icon-btn"
              data-testid={`${p}seek-back-btn`}
              onClick={() => void run(() => bridge.player.seek(-10, 'relative'))}
              aria-label="Voltar 10 segundos (←)"
              title="Voltar 10 segundos (←)"
            >
              <SkipBackIcon />
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid={`${p}seek-forward-btn`}
              onClick={() => void run(() => bridge.player.seek(10, 'relative'))}
              aria-label="Avançar 10 segundos (→)"
              title="Avançar 10 segundos (→)"
            >
              <SkipForwardIcon />
            </button>
          </>
        )}
        <button
          type="button"
          className="icon-btn"
          data-testid={`${p}stop-btn`}
          onClick={() => void run(() => bridge.player.stop())}
          disabled={stopDisabled}
          aria-label="Parar"
          title="Parar"
        >
          <StopIcon />
        </button>
        {overlay ? (
          // Overlay: slider vertical em popover abrindo para CIMA sobre o
          // vídeo (hover/foco no grupo revela; clique no botão alterna mudo).
          <span
            className="volume-group volume-group-overlay"
            onMouseEnter={() => setVolumeHover(true)}
            onMouseLeave={() => setVolumeHover(false)}
          >
            <span className="volume-popover-up" data-testid={`${p}volume-popover`}>
              {volumeSlider}
            </span>
            <button
              type="button"
              className="icon-btn"
              data-testid={`${p}mute-toggle`}
              onClick={() => void run(() => bridge.player.setMuted(!muted))}
              aria-pressed={muted}
              aria-label={muted ? 'Ativar som (M)' : 'Mudo (M)'}
              title={muted ? 'Ativar som (M)' : 'Mudo (M)'}
            >
              <VolumeIcon level={volumeLevel(muted, volumeShown)} />
            </button>
          </span>
        ) : (
          // Painel: slider compacto ao lado do botão de mudo (nunca popover —
          // a janela nativa mpv --wid cobriria qualquer coisa sobre o vídeo).
          <span className="volume-group">
            {volumeSlider}
            <button
              type="button"
              className="icon-btn"
              data-testid={`${p}mute-toggle`}
              onClick={() => void run(() => bridge.player.setMuted(!muted))}
              aria-pressed={muted}
              aria-label={muted ? 'Ativar som (M)' : 'Mudo (M)'}
              title={muted ? 'Ativar som (M)' : 'Mudo (M)'}
            >
              <VolumeIcon level={volumeLevel(muted, volumeShown)} />
            </button>
          </span>
        )}
      </div>

      <div className="controls-group controls-right">
        {clockVisible && (
          <span className="overlay-clock" data-testid={`${p}clock`}>
            {formatClockSeconds(state?.positionSec ?? 0)}
            {state?.durationSec != null
              ? ` / ${formatClockSeconds(state.durationSec)}`
              : ''}
          </span>
        )}
        {hasTracks && (
          <span className="tracks-wrap" ref={tracksWrapRef}>
            <button
              type="button"
              className="icon-btn"
              data-testid={`${p}tracks-btn`}
              onClick={() => setTracksOpen((open) => !open)}
              aria-haspopup="true"
              aria-expanded={tracksOpen}
              aria-label="Áudio e legendas"
              title="Áudio e legendas"
            >
              <SubtitlesIcon />
            </button>
            {tracksOpen && (
              <div
                className={overlay ? 'tracks-menu tracks-menu-up' : 'tracks-menu'}
                data-testid={`${p}tracks-menu`}
                role="menu"
                ref={tracksMenuRef}
              >
                {menuContent}
              </div>
            )}
          </span>
        )}
        {/* Em tela cheia só existe UM botão de tela cheia (o deste grupo, com o
            ícone de sair) — o botão de modo teatro fica oculto para não
            duplicar o comando no rodapé (bug 2, padrão YouTube/Netflix). */}
        {!isFullscreen && (
          <button
            type="button"
            className="theater-btn icon-btn"
            data-testid={`${p}theater-btn`}
            onClick={onToggleTheater}
            aria-pressed={theater}
            aria-label={theater ? 'Reduzir modo teatro' : 'Ativar modo teatro'}
            title="Modo teatro (T)"
          >
            {theater ? <TheaterCollapseIcon /> : <TheaterExpandIcon />}
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          data-testid={`${p}fullscreen-btn`}
          onClick={onToggleFullscreen}
          // Sair da tela cheia é sempre possível (inclusive com mídia idle
          // após Parar); entrar exige mídia ativa — mesma regra do botão.
          disabled={!canFullscreen && !isFullscreen}
          aria-pressed={isFullscreen}
          aria-label={isFullscreen ? 'Sair da tela cheia' : 'Ativar tela cheia'}
          title={isFullscreen ? 'Sair da tela cheia (F)' : 'Tela cheia (F)'}
        >
          {isFullscreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
        </button>
      </div>
    </div>
  );
}