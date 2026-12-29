import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { PlayerPanel } from '../components/PlayerPanel.js';
import { usePlayerState } from '../hooks/usePlayerState.js';

const ITEM: MediaItem = {
  id: 'movie-1',
  sourceId: 'src-demo',
  title: 'Silenciosa Fronteira',
  streamUrl: 'https://stream.demo.local/movies/1.mp4',
  category: 'movie',
  groupTitle: 'Ação',
  isFavorite: false,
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
    currentItemId: ITEM.id,
    currentTitle: ITEM.title,
    positionSec: 0,
    durationSec: 3600,
    volume: 80,
    muted: false,
    tracks: [],
    errorMessage: null,
    engineBinaryPath: DIAGNOSTICS.binaryPath,
    ...overrides,
  };
}

function renderPanel(state: PlayerState, selected: MediaItem | null = ITEM) {
  const bridge = createMockBridge({ engineAvailable: true });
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
  return bridge;
}

describe('estados loading/buffering/error do player', () => {
  it('status loading mostra o indicador Carregando…', () => {
    renderPanel(makeState({ status: 'loading' }));
    expect(screen.getByTestId('player-loading')).toHaveTextContent('Carregando…');
    expect(screen.queryByTestId('player-buffering')).not.toBeInTheDocument();
    expect(screen.queryByTestId('player-error-block')).not.toBeInTheDocument();
  });

  it('status buffering mostra o indicador Bufferizando…', () => {
    renderPanel(makeState({ status: 'buffering' }));
    expect(screen.getByTestId('player-buffering')).toHaveTextContent('Bufferizando…');
    expect(screen.queryByTestId('player-loading')).not.toBeInTheDocument();
  });

  it('status error mostra a mensagem e o retry reproduce o item selecionado', async () => {
    const bridge = renderPanel(makeState({ status: 'error', errorMessage: 'Stream caiu' }));
    const playSpy = vi.spyOn(bridge.player, 'play');

    expect(screen.getByTestId('player-error-message')).toHaveTextContent('Stream caiu');
    expect(screen.getByTestId('retry-btn')).toBeEnabled();

    const user = userEvent.setup();
    await user.click(screen.getByTestId('retry-btn'));
    expect(playSpy).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: ITEM.id, streamUrl: ITEM.streamUrl }),
    );
  });

  it('retry fica desabilitado sem item selecionado e sem requisição anterior', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha' }), null);
    expect(screen.getByTestId('retry-btn')).toBeDisabled();
  });

  it('sem duração (ao vivo) não mostra seek nem retry indevido', () => {
    renderPanel(makeState({ status: 'playing', durationSec: null }));
    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
    expect(screen.getByTestId('player-live')).toBeInTheDocument();
  });

  it('seekable=false com duração > 0 esconde o seek e mostra o selo Ao vivo', () => {
    // Caso definido pela spec: o selo "Ao vivo" vale por seekable, não por duração.
    renderPanel(makeState({ status: 'playing', durationSec: 3600, seekable: false }));
    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
    expect(screen.getByTestId('player-live')).toBeInTheDocument();
  });
});

describe('revision monotônico (usePlayerState)', () => {
  it('snapshot com revision mais antigo não regrede o estado', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    vi.spyOn(bridge.player, 'getState').mockResolvedValue({ ...makeState(), revision: 5 });
    let emit: ((state: PlayerState) => void) | null = null;
    vi.spyOn(bridge.player, 'onStateChanged').mockImplementation((listener) => {
      emit = listener;
      return () => undefined;
    });

    const { result } = renderHook(() => usePlayerState(bridge));
    await waitFor(() => {
      expect(result.current?.revision).toBe(5);
    });

    // Snapshot mais antigo que o último aplicado: ignorado (não regredir).
    act(() => {
      emit?.({ ...makeState(), revision: 3, positionSec: 99 });
    });
    expect(result.current?.positionSec).toBe(0);

    // Snapshot mais novo: aplicado.
    act(() => {
      emit?.({ ...makeState(), revision: 7, positionSec: 42 });
    });
    expect(result.current?.positionSec).toBe(42);
  });
});
