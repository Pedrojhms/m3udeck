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

// Barra de controles unificada do player (FE-PLAYER-ICONS): mesmo conjunto de
// controles no painel lateral, no Modo Teatro e no HUD de Tela Cheia.
//
// Grupo esquerdo: play/pause unificado (ícone dinâmico), voltar/avançar 10 s
// (apenas quando seekable), parar (■) e volume + mudo (slider compacto ao lado
// do botão de ícone — nunca popover, que a janela nativa mpv --wid cobriria).
// Grupo direito: botão de faixas (áudio/legendas) com popover escuro abrindo
// para BAIXO (fora da .player-viewport). No HUD de tela cheia o menu não pode
// abrir sobre a janela mpv nem fora da tela, então flui como linha própria da
// barra: wrapper .tracks-menu-row (flex 0 0 100%) + menu .tracks-menu-flow
// com teto de altura, rolagem interna e itens que não encolhem.
//
// O componente está presente em dois pontos do DOM a cada render (barra do painel
// + barra do HUD em tela cheia), então todo data-testid recebe o prefixo
// `idPrefix` ('' no painel, 'hud-' no HUD) para não colidir.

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
  /** Prefixo dos data-testids ('' painel, 'hud-' HUD). */
  idPrefix?: string;
  /** HUD: o botão de tela cheia é "sair" e mantém o testid essencial. */
  fullscreenTestId?: string;
  /** HUD: sem botão de teatro (o catálogo já está recolhido). */
  hideTheater?: boolean;
  /** HUD: o menu de faixas flui como linha própria da barra (a faixa inferior
   *  expande e a viewport encolhe) em vez de popover absoluto, que na borda
   *  inferior do monitor abriria para fora da tela. */
  hud?: boolean;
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
  fullscreenTestId,
  hideTheater = false,
  hud = false,
}: PlayerControlsBarProps) {
  const p = idPrefix;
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
      // No HUD o menu flui fora do wrap (linha própria da barra): clique
      // dentro dele também é clique interno.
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

  const playDisabled =
    !selected || missingBinary || status === 'loading' || status === 'buffering';
  const playLabel = isPlaying
    ? 'Pausar (Espaço)'
    : isPaused
      ? 'Retomar (Espaço)'
      : 'Reproduzir';
  const stopDisabled = status === 'idle' || missingBinary;
  const volumeShown = volumeDrag ?? volume;

  const selectTrack = (type: MediaTrackType, id: number | null) => {
    setTracksOpen(false);
    void run(() => bridge.player.selectTrack(type, id));
  };

  // Conteúdo do menu de faixas: mesmo conjunto no painel (popover absoluto
  // ancorado à direita do grupo) e no HUD (linha própria da barra).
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

  return (
    <div
      className={hud ? 'player-controls player-controls-hud' : 'player-controls'}
      data-testid={`${p}player-controls`}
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
        <span className="volume-group">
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
      </div>

      <div className="controls-group controls-right">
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
            {tracksOpen && !hud && (
              <div className="tracks-menu" data-testid={`${p}tracks-menu`} role="menu">
                {menuContent}
              </div>
            )}
          </span>
        )}
        {!hideTheater && (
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
          data-testid={fullscreenTestId ?? `${p}fullscreen-btn`}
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
      {hud && tracksOpen && (
        <div className="tracks-menu-row">
          <div
            className="tracks-menu tracks-menu-flow"
            data-testid={`${p}tracks-menu`}
            role="menu"
            ref={tracksMenuRef}
          >
            {menuContent}
          </div>
        </div>
      )}
    </div>
  );
}
