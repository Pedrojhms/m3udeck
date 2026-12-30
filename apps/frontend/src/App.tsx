import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { EngineDiagnostics, MediaItem, PlaylistSource } from '@m3udeck/contracts';
import { getBridge } from './api/bridge.js';
import { CatalogView, type CatalogSection } from './components/CatalogView.js';
import { PlayerPanel } from './components/PlayerPanel.js';
import { PlaylistsManager } from './components/PlaylistsManager.js';
import { Sidebar, type Section } from './components/Sidebar.js';
import { UpdateBanner } from './components/UpdateBanner.js';
import { usePlayerShortcuts } from './hooks/usePlayerShortcuts.js';
import { usePlayerState } from './hooks/usePlayerState.js';
import { usePlayerWidth, PLAYER_WIDTH_MIN } from './hooks/usePlayerWidth.js';

/** Sinal de reprodução em 1 ação: o PlayerPanel executa com tratamento de erro próprio. */
interface PlaySignal {
  item: MediaItem;
  nonce: number;
}

/** Largura do divisor arrastável entre catálogo e player (px). */
const HANDLE_WIDTH = 6;

export function App() {
  const bridge = useMemo(() => getBridge(), []);
  const [section, setSection] = useState<Section>('live');
  const [sources, setSources] = useState<PlaylistSource[]>([]);
  const [selected, setSelected] = useState<MediaItem | null>(null);
  const [diagnostics, setDiagnostics] = useState<EngineDiagnostics | null>(null);
  const [theater, setTheater] = useState(false);
  const [playSignal, setPlaySignal] = useState<PlaySignal | null>(null);
  const playNonceRef = useRef(0);
  const playerState = usePlayerState(bridge);
  const { width, maxWidth, previewWidth, commitWidth } = usePlayerWidth();
  const shellRef = useRef<HTMLDivElement | null>(null);
  // O PlayerPanel registra aqui o toggle de tela cheia para o atalho F.
  const fullscreenToggleRef = useRef<(() => void) | null>(null);

  const refreshSources = useCallback(() => {
    bridge.playlists
      .listSources()
      .then(setSources)
      .catch(() => setSources([]));
  }, [bridge]);

  useEffect(() => {
    refreshSources();
    bridge.player
      .getDiagnostics()
      .then(setDiagnostics)
      .catch(() => setDiagnostics(null));
  }, [bridge, refreshSources]);

  const catalogSection = section as CatalogSection;
  const showCatalog = section !== 'playlists';

  const toggleTheater = useCallback(() => setTheater((value) => !value), []);
  const toggleFullscreen = useCallback(() => fullscreenToggleRef.current?.(), []);
  const shortcutActions = useMemo(
    () => ({ onToggleTheater: toggleTheater, onToggleFullscreen: toggleFullscreen }),
    [toggleTheater, toggleFullscreen],
  );
  usePlayerShortcuts(bridge, playerState, shortcutActions);

  // PLAYER-OVERLAY-FE: estado de view (teatro/tela cheia) publicado à janela
  // Overlay via PLAYER_VIEW_STATE; a Overlay consulta o estado ao montar e
  // assina as mudanças. Preloads sem o método opcional degradam sem erro.
  const [fullscreen, setFullscreen] = useState(false);
  const onFullscreenChange = useCallback((value: boolean) => setFullscreen(value), []);
  useEffect(() => {
    void bridge.player.setViewState?.({ theater, fullscreen });
  }, [bridge, theater, fullscreen]);

  // Comandos enviados pela janela Overlay (PLAYER_OVERLAY_COMMAND). Tela
  // cheia e sair dela agora são alternados pelo próprio processo principal
  // (B1-R3: o setFullScreen do BrowserWindow não exige user activation — o
  // clique acontece na janela Overlay, então o requestFullscreen do renderer
  // penduraria sem gesto); aqui só chega o teatro, estado puro de UI da
  // janela principal.
  useEffect(() => {
    const unsubscribe = bridge.player.onOverlayCommand?.((command) => {
      if (command === 'toggle-theater') toggleTheater();
    });
    return unsubscribe;
  }, [bridge, toggleTheater]);

  // Reprodução em 1 ação: seleciona e sinaliza o PlayerPanel para dar play
  // imediatamente (duplo clique na linha, Enter no item selecionado, botão ▶).
  const handlePlay = useCallback((item: MediaItem) => {
    setSelected(item);
    playNonceRef.current += 1;
    setPlaySignal({ item, nonce: playNonceRef.current });
  }, []);

  // Divisor arrastável: durante o arraste só a largura muda (preview); o
  // commit no pointerup persiste em localStorage com limites min/max seguros.
  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const handle = event.currentTarget;
    // Captura de ponteiro mantém o arraste mesmo se o cursor sair do divisor;
    // ambientes sem ponteiro ativo (jsdom) simplesmente seguem sem captura.
    try {
      handle.setPointerCapture?.(event.pointerId);
    } catch {
      /* noop */
    }
    const shell = shellRef.current;
    const shellRight = shell != null ? shell.getBoundingClientRect().right : window.innerWidth;
    const widthAt = (clientX: number): number => shellRight - clientX - HANDLE_WIDTH;
    const move = (moveEvent: PointerEvent): void => {
      previewWidth(widthAt(moveEvent.clientX));
    };
    const up = (upEvent: PointerEvent): void => {
      try {
        handle.releasePointerCapture?.(upEvent.pointerId);
      } catch {
        /* noop */
      }
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      commitWidth(widthAt(upEvent.clientX));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  // Acessibilidade do divisor: setas ajustam a largura em passos de 16px.
  const onSeparatorKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      commitWidth(width + 16);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      commitWidth(width - 16);
    }
  };

  return (
    // Wrapper externo em coluna flex: o banner de atualização vive ACIMA do
    // grid do app (linha própria), então a ausência do banner não reserva nem
    // prende os filhos numa linha `auto` — o .app-shell ocupa 100% da altura
    // restante em qualquer modo (M5-D).
    <div className="app-body">
      <UpdateBanner bridge={bridge} />
      <div
        className={`app-shell${theater ? ' theater' : ''}`}
        ref={shellRef}
        style={theater ? undefined : { gridTemplateColumns: `220px 1fr ${HANDLE_WIDTH}px ${width}px` }}
      >
        {/* Modo Teatro oculta (não desmonta) sidebar/catálogo/divisor: busca,
            filtro e scroll do catálogo são preservados ao sair do Teatro. */}
        <Sidebar section={section} onSelect={setSection} hidden={theater} />
        <main className="app-main" hidden={theater}>
          {showCatalog ? (
            <CatalogView
              key={catalogSection}
              bridge={bridge}
              section={catalogSection}
              sources={sources}
              selectedId={selected?.id ?? null}
              onSelect={setSelected}
              onPlay={handlePlay}
            />
          ) : (
            <PlaylistsManager bridge={bridge} sources={sources} onChanged={refreshSources} />
          )}
        </main>
        <div
          className="resize-handle"
          data-testid="resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Ajustar largura do player"
          aria-valuemin={PLAYER_WIDTH_MIN}
          aria-valuemax={maxWidth}
          aria-valuenow={width}
          tabIndex={theater ? -1 : 0}
          hidden={theater}
          onPointerDown={startResize}
          onKeyDown={onSeparatorKeyDown}
        />
        <PlayerPanel
          bridge={bridge}
          selected={selected}
          state={playerState}
          diagnostics={diagnostics}
          onDiagnostics={setDiagnostics}
          theater={theater}
          onToggleTheater={toggleTheater}
          playSignal={playSignal}
          fullscreenToggleRef={fullscreenToggleRef}
          onFullscreenChange={onFullscreenChange}
        />
      </div>
    </div>
  );
}