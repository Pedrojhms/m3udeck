import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { PlayerPanel } from '../components/PlayerPanel.js';

const MOVIE: MediaItem = {
  id: 'movie-1',
  sourceId: 'src-demo',
  title: 'Silenciosa Fronteira',
  streamUrl: 'https://stream.demo.local/movies/1.mp4',
  category: 'movie',
  groupTitle: 'Ação',
  isFavorite: false,
  lastPositionSec: 300,
};

const DIAGNOSTICS: EngineDiagnostics = {
  available: true,
  binaryPath: 'C:\\Tools\\mpv\\mpv.exe',
  version: 'mpv 0.39.0',
  errorMessage: null,
};

function makeState(overrides: Partial<PlayerState> = {}): PlayerState {
  return {
    status: 'playing',
    currentItemId: MOVIE.id,
    currentTitle: MOVIE.title,
    positionSec: 10,
    durationSec: 3600,
    seekable: true,
    volume: 80,
    muted: false,
    tracks: [
      { id: 1, type: 'audio', title: 'Áudio original', lang: 'por', selected: true, isDefault: true },
      { id: 2, type: 'audio', title: 'Áudio alternativo', lang: 'eng', selected: false },
      { id: 3, type: 'sub', title: 'Legendas', lang: 'por', selected: false },
    ],
    errorMessage: null,
    engineBinaryPath: DIAGNOSTICS.binaryPath,
    ...overrides,
  };
}

/** Bridge mock com os métodos do player trocados por spies graváveis. */
function makeBridge() {
  const bridge = createMockBridge({ engineAvailable: true });
  const calls = {
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    seek: vi.fn(async () => undefined),
    selectTrack: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setMuted: vi.fn(async () => undefined),
  };
  bridge.player.play = calls.play;
  bridge.player.pause = calls.pause;
  bridge.player.resume = calls.resume;
  bridge.player.stop = calls.stop;
  bridge.player.seek = calls.seek;
  bridge.player.selectTrack = calls.selectTrack;
  bridge.player.setVolume = calls.setVolume;
  bridge.player.setMuted = calls.setMuted;
  return { bridge, calls };
}

function renderPanel(
  bridge: ReturnType<typeof makeBridge>['bridge'],
  state: PlayerState,
  selected: MediaItem | null = MOVIE,
) {
  render(
    <PlayerPanel
      bridge={bridge}
      selected={selected}
      state={state}
      diagnostics={DIAGNOSTICS}
      onDiagnostics={vi.fn()}
      theater={false}
      onToggleTheater={vi.fn()}
      playSignal={null}
      fullscreenToggleRef={{ current: null }}
    />,
  );
}

afterEach(cleanup);

describe('PlayerPanel barra de controles unificada (FE-PLAYER-ICONS)', () => {
  it('Play unificado em idle reproduz o item selecionado', async () => {
    const { bridge, calls } = makeBridge();
    renderPanel(bridge, makeState({ status: 'idle', currentItemId: null }));
    fireEvent.click(screen.getByTestId('play-btn'));
    await waitFor(() => expect(calls.play).toHaveBeenCalled());
  });

  it('O mesmo botão pausa quando playing e retoma quando paused', async () => {
    const { bridge, calls } = makeBridge();
    const { rerender } = render(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'playing' })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    // playing → o mesmo botão pausa
    fireEvent.click(screen.getByTestId('play-btn'));
    await waitFor(() => expect(calls.pause).toHaveBeenCalled());
    // paused → o mesmo botão retoma
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'paused' })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    fireEvent.click(screen.getByTestId('play-btn'));
    await waitFor(() => expect(calls.resume).toHaveBeenCalled());
  });

  it('Parar desabilita em idle e chama stop quando tocando', async () => {
    const { bridge, calls } = makeBridge();
    const { rerender } = render(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'idle', currentItemId: null })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect((screen.getByTestId('stop-btn') as HTMLButtonElement).disabled).toBe(true);
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'playing' })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    fireEvent.click(screen.getByTestId('stop-btn'));
    await waitFor(() => expect(calls.stop).toHaveBeenCalled());
  });

  it('±10 s visíveis apenas quando seekable', () => {
    const { bridge } = makeBridge();
    const { rerender } = render(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'playing', seekable: true })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(screen.getByTestId('seek-back-btn')).toBeInTheDocument();
    expect(screen.getByTestId('seek-forward-btn')).toBeInTheDocument();
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ status: 'playing', seekable: false, durationSec: null })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(screen.queryByTestId('seek-back-btn')).toBeNull();
    expect(screen.queryByTestId('seek-forward-btn')).toBeNull();
  });

  it('Volume: slider compacto chama setVolume no commit e mudo alterna setMuted', async () => {
    const { bridge, calls } = makeBridge();
    renderPanel(bridge, makeState());
    const slider = screen.getByTestId('volume-slider') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.blur(slider);
    await waitFor(() => expect(calls.setVolume).toHaveBeenCalledWith(40));

    fireEvent.click(screen.getByTestId('mute-toggle'));
    await waitFor(() => expect(calls.setMuted).toHaveBeenCalledWith(true));
  });

  it('Ícone de volume dinâmico: data-icon volume-muted/low/medium/high', () => {
    const { bridge } = makeBridge();
    const icon = () =>
      screen.getByTestId('mute-toggle').querySelector('svg') as SVGElement;
    const renderWith = (state: PlayerState) =>
      render(
        <PlayerPanel
          bridge={bridge}
          selected={MOVIE}
          state={state}
          diagnostics={DIAGNOSTICS}
          onDiagnostics={vi.fn()}
          theater={false}
          onToggleTheater={vi.fn()}
          playSignal={null}
          fullscreenToggleRef={{ current: null }}
        />,
      );
    const { rerender } = renderWith(makeState({ volume: 80 }));
    expect(icon()).toHaveAttribute('data-icon', 'volume-high');
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ volume: 50 })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(icon()).toHaveAttribute('data-icon', 'volume-medium');
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ volume: 20 })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(icon()).toHaveAttribute('data-icon', 'volume-low');
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={makeState({ volume: 80, muted: true })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(icon()).toHaveAttribute('data-icon', 'volume-muted');
  });

  it('Ícone de volume: limites — 0 sem mudo vira muted; 33/34 e 66/67 nas fronteiras', () => {
    const { bridge } = makeBridge();
    const panel = (state: PlayerState) => (
      <PlayerPanel
        bridge={bridge}
        selected={MOVIE}
        state={state}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />
    );
    const icon = () =>
      screen.getByTestId('mute-toggle').querySelector('svg') as SVGElement;
    const cases: Array<[number, boolean, string]> = [
      [0, false, 'volume-muted'], // volume 0 sem mudo também é muted
      [33, false, 'volume-low'],
      [34, false, 'volume-medium'],
      [66, false, 'volume-medium'],
      [67, false, 'volume-high'],
    ];
    for (const [volume, muted, expected] of cases) {
      cleanup();
      render(panel(makeState({ volume, muted })));
      expect(icon(), `volume ${volume}`).toHaveAttribute('data-icon', expected);
    }
  });

  it('Menu de faixas: botão abre o popover e seleciona áudio/legenda', async () => {
    const { bridge, calls } = makeBridge();
    renderPanel(bridge, makeState());
    fireEvent.click(screen.getByTestId('tracks-btn'));
    expect(screen.getByTestId('tracks-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('audio-track-option-2'));
    await waitFor(() => expect(calls.selectTrack).toHaveBeenCalledWith('audio', 2));
    // A seleção fecha o menu; reabre para a legenda.
    fireEvent.click(screen.getByTestId('tracks-btn'));
    fireEvent.click(screen.getByTestId('sub-track-option-3'));
    await waitFor(() => expect(calls.selectTrack).toHaveBeenCalledWith('sub', 3));
  });

  it('Botão de faixas fica oculto quando não há faixas', () => {
    const { bridge } = makeBridge();
    renderPanel(bridge, makeState({ tracks: [] }));
    expect(screen.queryByTestId('tracks-btn')).toBeNull();
  });

  it('Erro do bridge aparece junto dos controles', async () => {
    const { bridge } = makeBridge();
    bridge.player.play = vi.fn().mockRejectedValue(new Error('sem sinal'));
    renderPanel(bridge, makeState({ status: 'idle', currentItemId: null }));
    fireEvent.click(screen.getByTestId('play-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('player-action-error')).toHaveTextContent('sem sinal'),
    );
  });
});