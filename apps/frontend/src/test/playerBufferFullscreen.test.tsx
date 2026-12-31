import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { usePlayerShortcuts } from '../hooks/usePlayerShortcuts.js';
import { OverlayApp } from '../components/OverlayApp.js';
import { PlayerPanel } from '../components/PlayerPanel.js';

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

describe('feedback de buffer na UI (Marco 5, Ponto B-FE)', () => {
  it('status buffering com bufferingPercent mostra "Bufferizando… NN%"', () => {
    renderPanel(makeState({ status: 'buffering', bufferingPercent: 42 }));
    expect(screen.getByTestId('player-status')).toHaveTextContent('Bufferizando… 42%');
  });

  it('status buffering sem bufferingPercent mantém o rótulo simples', () => {
    renderPanel(makeState({ status: 'buffering' }));
    expect(screen.getByTestId('player-status')).toHaveTextContent('Bufferizando…');
  });

  it('pré-buffer em loading com bufferingPercent mostra o número (independe do status)', () => {
    renderPanel(makeState({ status: 'loading', bufferingPercent: 15 }));
    expect(screen.getByTestId('player-status')).toHaveTextContent('Bufferizando… 15%');
  });

  it('bufferingPercent 0 não troca o rótulo do status', () => {
    renderPanel(makeState({ status: 'playing', bufferingPercent: 0 }));
    expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
  });

  it('mídia pausada com bufferingPercent prioriza o selo "Pausado" (FE-PLAYER-ICONS)', () => {
    renderPanel(makeState({ status: 'paused', bufferingPercent: 100 }));
    const badge = screen.getByTestId('player-status');
    expect(badge).toHaveTextContent('Pausado');
    expect(badge).not.toHaveTextContent('Bufferizando');
  });

  it('status playing com bufferingPercent 100 mostra "Reproduzindo" — o mpv mantém cache em 100 (bug 5)', () => {
    renderPanel(makeState({ status: 'playing', bufferingPercent: 100 }));
    const badge = screen.getByTestId('player-status');
    expect(badge).toHaveTextContent('Reproduzindo');
    expect(badge).not.toHaveTextContent('Bufferizando');
  });

  it('canal AO VIVO não-seekable não mostra relógio no painel, mesmo com duração (bug 5)', () => {
    renderPanel(makeState({ status: 'playing', seekable: false, durationSec: 7200 }));
    expect(screen.queryByTestId('player-time')).not.toBeInTheDocument();
  });

  it('faixa de buffer na seek: posição + bufferedAheadSec proporcionais à duração', () => {
    renderPanel(makeState({ positionSec: 600, durationSec: 3600, bufferedAheadSec: 300 }));
    const band = screen.getByTestId('seek-buffer-band');
    const left = Number.parseFloat((band as HTMLElement).style.left);
    const width = Number.parseFloat((band as HTMLElement).style.width);
    expect(left).toBeCloseTo((600 / 3600) * 100, 3);
    expect(width).toBeCloseTo((300 / 3600) * 100, 3);
  });

  it('faixa de buffer é limitada ao fim da duração (clamp em 100%)', () => {
    renderPanel(makeState({ positionSec: 3500, durationSec: 3600, bufferedAheadSec: 300 }));
    const band = screen.getByTestId('seek-buffer-band');
    const left = Number.parseFloat((band as HTMLElement).style.left);
    const width = Number.parseFloat((band as HTMLElement).style.width);
    expect(left).toBeCloseTo((3500 / 3600) * 100, 3);
    expect(left + width).toBeCloseTo(100, 3);
  });

  it('sem bufferedAheadSec não há faixa de buffer na seek', () => {
    renderPanel(makeState({ positionSec: 600, durationSec: 3600 }));
    expect(screen.queryByTestId('seek-buffer-band')).not.toBeInTheDocument();
  });

  it('ao vivo (sem duração) não mostra faixa de buffer nem slider absoluto', () => {
    renderPanel(makeState({ durationSec: null, bufferedAheadSec: 120 }));
    expect(screen.queryByTestId('seek-buffer-band')).not.toBeInTheDocument();
    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
  });
});

describe('Overlay HUD sobre o vídeo (PLAYER-OVERLAY-FE)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Renderiza a view Overlay com bridge mock e devolve o bridge. */
  function renderOverlay(): ReturnType<typeof createMockBridge> {
    const bridge = createMockBridge({ engineAvailable: true });
    render(<OverlayApp bridge={bridge} />);
    return bridge;
  }

  /** Toca o item do teste e aguarda a transição loading → playing. */
  async function play(bridge: ReturnType<typeof createMockBridge>): Promise<void> {
    await act(async () => {
      await bridge.player.play({
        itemId: ITEM.id,
        title: ITEM.title,
        streamUrl: ITEM.streamUrl,
        category: 'movie',
      });
    });
    act(() => {
      vi.advanceTimersByTime(0); // playLoadingMs = 0: loading → playing.
    });
  }

  it('HUD visível ao montar; some após ~2,8 s reproduzindo e volta com movimento', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const root = screen.getByTestId('overlay-root');
    expect(root).not.toHaveClass('overlay-hud-hidden');
    expect(screen.getByTestId('overlay-top')).toBeInTheDocument();
    expect(screen.getByTestId('overlay-bottom')).toBeInTheDocument();

    // 2,8 s sem movimento (reproduzindo) esconde com fade.
    act(() => {
      vi.advanceTimersByTime(2799);
    });
    expect(root).not.toHaveClass('overlay-hud-hidden');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(root).toHaveClass('overlay-hud-hidden');

    // Qualquer movimento volta a mostrar o HUD.
    fireEvent.mouseMove(root);
    expect(root).not.toHaveClass('overlay-hud-hidden');
  });

  it('mídia pausada segura o HUD visível mesmo após 5 s', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    await act(async () => {
      await bridge.player.pause();
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('overlay-root')).not.toHaveClass('overlay-hud-hidden');
  });

  it('mouse sobre os controles segura o HUD visível', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    fireEvent.mouseEnter(screen.getByTestId('overlay-play-btn'));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('overlay-root')).not.toHaveClass('overlay-hud-hidden');
  });

  it('clique simples na área transparente alterna play/pause', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const pauseSpy = vi.spyOn(bridge.player, 'pause');
    const resumeSpy = vi.spyOn(bridge.player, 'resume');

    fireEvent.click(screen.getByTestId('overlay-root'));
    act(() => {
      vi.advanceTimersByTime(300); // além do atraso de duplo clique.
    });
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('overlay-root'));
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(resumeSpy).toHaveBeenCalled();
  });

  it('duplo clique na área transparente envia toggle-fullscreen à janela principal', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const spy = vi.spyOn(bridge.player, 'sendOverlayCommand');
    fireEvent.doubleClick(screen.getByTestId('overlay-root'));
    expect(spy).toHaveBeenCalledWith('toggle-fullscreen');
  });

  it('controles da overlay acionam o bridge (pausar, ±10s, mudo)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const pauseSpy = vi.spyOn(bridge.player, 'pause');
    const seekSpy = vi.spyOn(bridge.player, 'seek');
    const muteSpy = vi.spyOn(bridge.player, 'setMuted');

    fireEvent.click(screen.getByTestId('overlay-play-btn'));
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('overlay-seek-forward-btn'));
    fireEvent.click(screen.getByTestId('overlay-seek-back-btn'));
    expect(seekSpy).toHaveBeenNthCalledWith(1, 10, 'relative');
    expect(seekSpy).toHaveBeenNthCalledWith(2, -10, 'relative');

    fireEvent.click(screen.getByTestId('overlay-mute-toggle'));
    expect(muteSpy).toHaveBeenCalledWith(true);
  });

  it('clique em <svg>/<path> interno dos controles não pausa nem alterna tela cheia (bug 3)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const pauseSpy = vi.spyOn(bridge.player, 'pause');
    const resumeSpy = vi.spyOn(bridge.player, 'resume');
    const cmdSpy = vi.spyOn(bridge.player, 'sendOverlayCommand');

    // O alvo é o interior do ícone (SVGElement, não HTMLElement): antes da
    // troca por `instanceof Element` + stopPropagation nas faixas, o clique
    // vazava para a área transparente da raiz e pausava o vídeo.
    for (const testid of ['overlay-seek-back-btn', 'overlay-seek-forward-btn', 'overlay-mute-toggle']) {
      const svg = screen.getByTestId(testid).querySelector('svg');
      expect(svg).not.toBeNull();
      const target = svg!.querySelector('path') ?? svg!;
      fireEvent.click(target);
      fireEvent.doubleClick(target);
    }
    act(() => {
      vi.advanceTimersByTime(300); // além do atraso de duplo clique da raiz.
    });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(cmdSpy).not.toHaveBeenCalledWith('toggle-fullscreen');
  });

  it('menu de faixas da overlay abre para CIMA sobre o vídeo (popover .tracks-menu-up)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    fireEvent.click(screen.getByTestId('overlay-tracks-btn'));
    const menu = screen.getByTestId('overlay-tracks-menu');
    expect(menu).toHaveClass('tracks-menu-up');
    expect(screen.getByTestId('overlay-audio-track-option-1')).toBeInTheDocument();
    expect(screen.getByTestId('overlay-sub-track-option-2')).toBeInTheDocument();
  });

  it('título da mídia e selo de estado no topo (Pausado / Ao vivo)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    expect(screen.getByTestId('overlay-title')).toHaveTextContent('Silenciosa Fronteira');

    await act(async () => {
      await bridge.player.pause();
    });
    expect(screen.getByTestId('overlay-badge')).toHaveTextContent('Pausado');
  });

  it('selo "Ao vivo" quando live sem duração', async () => {
    const bridge = createMockBridge({ engineAvailable: true, durationSec: null });
    render(<OverlayApp bridge={bridge} />);
    await act(async () => {
      await bridge.player.play({
        itemId: ITEM.id,
        title: ITEM.title,
        streamUrl: ITEM.streamUrl,
        category: 'live',
      });
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.getByTestId('overlay-badge')).toHaveTextContent('Ao vivo');
  });

  it('canal AO VIVO não-seekable não mostra relógio na overlay (bug 5)', async () => {
    const bridge = createMockBridge({ engineAvailable: true, durationSec: null });
    render(<OverlayApp bridge={bridge} />);
    await act(async () => {
      await bridge.player.play({
        itemId: ITEM.id,
        title: ITEM.title,
        streamUrl: ITEM.streamUrl,
        category: 'live',
      });
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(screen.getByTestId('overlay-badge')).toHaveTextContent('Ao vivo');
    expect(screen.queryByTestId('overlay-clock')).not.toBeInTheDocument();
  });

  it('relógio posição/duração no grupo direito da barra', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    await act(async () => {
      await bridge.player.seek(18, 'absolute');
    });
    expect(screen.getByTestId('overlay-clock')).toHaveTextContent('0:18 / 1:00:00');
  });

  it('botão de sair da tela cheia: topo só com título + selo; único botão no rodapé (bug 2)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    await act(async () => {
      await bridge.player.setViewState?.({ theater: false, fullscreen: true });
    });
    // O topo não renderiza mais o botão de sair — ele duplicava o do rodapé.
    expect(screen.queryByTestId('overlay-exit-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('overlay-top')).toContainElement(screen.getByTestId('overlay-title'));
    // O rodapé mantém o único botão de tela cheia, agora com ícone/label de sair.
    const fsBtn = screen.getByTestId('overlay-fullscreen-btn');
    expect(fsBtn).toHaveAttribute('aria-label', 'Sair da tela cheia');
    expect(fsBtn).toBeEnabled();
    // O botão de modo teatro fica oculto enquanto isFullscreen (padrão
    // YouTube/Netflix: um único controle de tela cheia no canto inferior).
    expect(screen.queryByTestId('overlay-theater-btn')).not.toBeInTheDocument();
    const spy = vi.spyOn(bridge.player, 'sendOverlayCommand');
    fireEvent.click(fsBtn);
    expect(spy).toHaveBeenCalledWith('toggle-fullscreen');
  });

  it('faixa de buffer na seek da overlay (posição + bufferedAheadSec)', async () => {
    const bridge = createMockBridge({ engineAvailable: true, bufferedAheadSec: 300 });
    render(<OverlayApp bridge={bridge} />);
    await act(async () => {
      await bridge.player.play({
        itemId: ITEM.id,
        title: ITEM.title,
        streamUrl: ITEM.streamUrl,
        category: 'movie',
        startPositionSec: 600,
      });
    });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    // Sem o bufferedAheadSec no mock o teste seria tautológico (a faixa nunca
    // existiria e o if/else passaria igual). Com a opção, a faixa existe e as
    // geometrias saem de posição (600s) e buffer (300s) sobre a duração
    // (3600s): left 16,667%, width 8,333%.
    const band = screen.getByTestId('overlay-seek-buffer-band');
    const left = Number.parseFloat((band as HTMLElement).style.left);
    const width = Number.parseFloat((band as HTMLElement).style.width);
    expect(left).toBeCloseTo((600 / 3600) * 100, 3);
    expect(width).toBeCloseTo((300 / 3600) * 100, 3);
  });

  it('arraste do seek: o thumb acompanha o ponteiro e o commit só no pointerup', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    const slider = screen.getByTestId('overlay-seek-slider') as HTMLInputElement;
    const seekSpy = vi.spyOn(bridge.player, 'seek');
    // Durante o arraste o thumb segue o valor local — o motor não recebe
    // enxurrada de seeks e o slider nunca volta à posição do mpv.
    fireEvent.change(slider, { target: { value: '30' } });
    expect(slider).toHaveValue('30');
    expect(seekSpy).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider);
    expect(seekSpy).toHaveBeenCalledTimes(1);
    expect(seekSpy).toHaveBeenCalledWith(30, 'absolute');
  });

  it('foco de ponteiro não trava o auto-hide (clique em controle não segura o HUD)', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    // Chromium/Windows focam o <button> no clique: sem o descarte do foco de
    // ponteiro, o auto-hide travaria após qualquer clique e o HUD nunca
    // sumiria (B5 rodada 1). Sequência real de clique de ponteiro:
    // pointerdown → focus → pointerup → click. O clique no mudo não pausa.
    const mute = screen.getByTestId('overlay-mute-toggle');
    fireEvent.pointerDown(mute);
    fireEvent.focus(mute);
    fireEvent.pointerUp(mute);
    fireEvent.click(mute);
    act(() => {
      vi.advanceTimersByTime(2800);
    });
    expect(screen.getByTestId('overlay-root')).toHaveClass('overlay-hud-hidden');
  });

  it('mouse parado sobre a barra de seek segura o HUD', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    fireEvent.mouseEnter(screen.getByTestId('overlay-seek'));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('overlay-root')).not.toHaveClass('overlay-hud-hidden');
  });

  it('mouse parado sobre o topo (título/selo) segura o HUD', async () => {
    const bridge = renderOverlay();
    await play(bridge);
    fireEvent.mouseEnter(screen.getByTestId('overlay-top'));
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('overlay-root')).not.toHaveClass('overlay-hud-hidden');
  });
});

describe('PlayerPanel no Teatro/Tela Cheia: controles redundantes ocultos', () => {
  it('no Modo Teatro o painel esconde status, seek e controles (a Overlay cobre o vídeo)', () => {
    render(
      <PlayerPanel
        bridge={createMockBridge({ engineAvailable: true })}
        selected={ITEM}
        state={makeState()}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(screen.queryByTestId('player-status-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
    expect(screen.queryByTestId('player-controls')).not.toBeInTheDocument();
    // O stage continua no DOM (a viewport do mpv é a mesma caixa).
    expect(screen.getByTestId('player-stage')).toBeInTheDocument();
  });

  it('em tela cheia o painel esconde os controles e notifica onFullscreenChange', () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const onFullscreenChange = vi.fn();
    render(
      <PlayerPanel
        bridge={bridge}
        selected={ITEM}
        state={makeState()}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
        onFullscreenChange={onFullscreenChange}
      />,
    );
    // Fora de tela cheia os controles do painel estão visíveis.
    expect(screen.getByTestId('player-status-row')).toBeInTheDocument();
    expect(screen.getByTestId('player-controls')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('fullscreen-btn'));
    expect(document.fullscreenElement).toBe(screen.getByTestId('player-stage'));
    expect(onFullscreenChange).toHaveBeenCalledWith(true);
    // Em tela cheia a barra do painel some (a Overlay cobre o vídeo).
    expect(screen.queryByTestId('player-status-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('player-controls')).not.toBeInTheDocument();
  });

  it('no Teatro sem mídia os controles do painel permanecem visíveis (a Overlay não existe)', () => {
    // A janela Overlay só existe com mídia ativa (o Main a destrói em
    // idle/missing_binary): esconder a barra do painel incondicionalmente no
    // Teatro deixava a tela sem nenhum controle — nem Reproduzir, nem sair do
    // Teatro (B4 rodada 1).
    render(
      <PlayerPanel
        bridge={createMockBridge({ engineAvailable: true })}
        selected={ITEM}
        state={makeState({ status: 'idle', currentItemId: null, currentTitle: null })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(screen.getByTestId('player-status-row')).toBeInTheDocument();
    expect(screen.getByTestId('player-controls')).toBeInTheDocument();
  });

  it('no Teatro com status error os controles do painel permanecem visíveis (a Overlay fica invisível junto)', () => {
    // B4-R2: com 'error' a viewport fica vazia (viewportEmpty) e o Main esconde
    // a janela — a Overlay se oculta pelo listener 'hide' do pai. Esconder a
    // barra do painel nesse estado deixava a tela sem nenhum controle: só o
    // bloco de erro e a tecla T como saída.
    render(
      <PlayerPanel
        bridge={createMockBridge({ engineAvailable: true })}
        selected={ITEM}
        state={makeState({ status: 'error', errorMessage: 'falha de reprodução' })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    expect(screen.getByTestId('player-controls')).toBeInTheDocument();
    expect(screen.getByTestId('player-status-row')).toBeInTheDocument();
  });
});

describe('atalho F sair da tela cheia com mídia idle (usePlayerShortcuts)', () => {
  const idleState = makeState({ status: 'idle', currentItemId: null });

  it('fora de tela cheia, F não entra em tela cheia sem mídia ativa', () => {
    const onToggleFullscreen = vi.fn();
    renderHook(() =>
      usePlayerShortcuts(createMockBridge({ engineAvailable: true }), idleState, {
        onToggleTheater: vi.fn(),
        onToggleFullscreen,
      }),
    );
    fireEvent.keyDown(window, { key: 'f' });
    expect(onToggleFullscreen).not.toHaveBeenCalled();
  });

  it('em tela cheia com mídia idle, F sai (o botão de sair fica habilitado)', () => {
    const onToggleFullscreen = vi.fn();
    renderHook(() =>
      usePlayerShortcuts(createMockBridge({ engineAvailable: true }), idleState, {
        onToggleTheater: vi.fn(),
        onToggleFullscreen,
      }),
    );
    // Entra em tela cheia por fora (o botão do painel exige mídia ativa);
    // o atalho precisa sair mesmo com status idle.
    const stage = document.createElement('div');
    document.body.appendChild(stage);
    stage.requestFullscreen();
    expect(document.fullscreenElement).toBe(stage);

    fireEvent.keyDown(window, { key: 'f' });
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);

    document.body.removeChild(stage);
  });

  it('com mídia ativa, F continua alternando a tela cheia', () => {
    const onToggleFullscreen = vi.fn();
    renderHook(() =>
      usePlayerShortcuts(createMockBridge({ engineAvailable: true }), makeState(), {
        onToggleTheater: vi.fn(),
        onToggleFullscreen,
      }),
    );
    fireEvent.keyDown(window, { key: 'F' });
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });
});
