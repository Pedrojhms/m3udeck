import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { usePlayerShortcuts } from '../hooks/usePlayerShortcuts.js';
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

/** Entrada em tela cheia via botão (o stub de fullscreen é síncrono). */
function enterFullscreen(): void {
  fireEvent.click(screen.getByTestId('fullscreen-btn'));
}

/** Avança os timers do auto-hide do HUD dentro do act(). */
function advanceHudTimers(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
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

describe('HUD de tela cheia com auto-hide (Marco 5, Ponto E-FE)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requestFullscreen é chamado sobre o player-stage e o HUD aparece', () => {
    renderPanel(makeState({ positionSec: 18, currentTitle: 'Silenciosa Fronteira' }));
    enterFullscreen();

    const stage = screen.getByTestId('player-stage');
    expect(document.fullscreenElement).toBe(stage);
    expect(stage).toHaveClass('fullscreen');
    expect(screen.getByTestId('hud-title')).toHaveTextContent('Silenciosa Fronteira');
    expect(screen.getByTestId('hud-status')).toHaveTextContent('Reproduzindo');
    expect(screen.getByTestId('hud-clock')).toHaveTextContent('0:18 / 1:00:00');
    expect(screen.getByTestId('hud-exit-btn')).toBeInTheDocument();
  });

  // Dependência assinada (decisão do tech-lead, rodada 1): no app real o
  // mousemove e o duplo clique sobre o vídeo só chegam ao DOM do renderer
  // quando o card de engine t_411f6481 aplicar setIgnoreMouseEvents(true) na
  // janela owned do mpv. O jsdom não exercita esse pass-through — os eventos
  // são disparados direto no stage/viewport, onde não existe janela owned.
  it('HUD some após ~3s sem movimento do mouse e volta com movimento', () => {
    renderPanel(makeState());
    enterFullscreen();
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();

    advanceHudTimers(2999);
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();
    advanceHudTimers(1);
    expect(screen.queryByTestId('hud-top')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();

    // Qualquer movimento no stage volta a mostrar as faixas.
    fireEvent.mouseMove(screen.getByTestId('player-stage'));
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();
  });

  it('mouse sobre as faixas do HUD segura o HUD visível', () => {
    renderPanel(makeState());
    enterFullscreen();

    fireEvent.mouseEnter(screen.getByTestId('hud-bottom'));
    advanceHudTimers(5000);
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();

    // Saiu do HUD: o auto-hide volta a contar e esconde após 3s.
    fireEvent.mouseLeave(screen.getByTestId('hud-bottom'));
    advanceHudTimers(3000);
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('mídia pausada mantém o HUD visível mesmo após 3s', () => {
    renderPanel(makeState({ status: 'paused' }));
    enterFullscreen();
    advanceHudTimers(5000);
    expect(screen.getByTestId('hud-top')).toBeInTheDocument();
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();
    // O botão unificado mostra o ícone de retomar (aria-label PT-BR + atalho).
    expect(screen.getByTestId('hud-play-btn')).toHaveAttribute('aria-label', 'Retomar (Espaço)');
  });

  it('botão "Sair da tela cheia" encerra o fullscreen e remove o HUD', () => {
    renderPanel(makeState());
    enterFullscreen();
    expect(document.fullscreenElement).toBe(screen.getByTestId('player-stage'));

    fireEvent.click(screen.getByTestId('hud-exit-btn'));
    expect(document.fullscreenElement).toBeNull();
    expect(screen.queryByTestId('hud-top')).not.toBeInTheDocument();
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('duplo clique no vídeo alterna a tela cheia', () => {
    renderPanel(makeState());
    const viewport = screen.getByTestId('player-viewport');

    fireEvent.doubleClick(viewport);
    expect(document.fullscreenElement).toBe(screen.getByTestId('player-stage'));
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();

    fireEvent.doubleClick(viewport);
    expect(document.fullscreenElement).toBeNull();
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('duplo clique sai da tela cheia mesmo com mídia idle (mesma regra do botão e do atalho F)', () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const panel = (state: PlayerState) => (
      <PlayerPanel
        bridge={bridge}
        selected={ITEM}
        state={state}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />
    );
    const { rerender } = render(panel(makeState()));
    enterFullscreen();
    expect(document.fullscreenElement).toBe(screen.getByTestId('player-stage'));

    // Mídia cai para idle em tela cheia: canFullscreen=false, mas o duplo
    // clique ainda deve sair (guard: !canFullscreen && !fullscreenElement).
    rerender(panel(makeState({ status: 'idle' })));
    fireEvent.doubleClick(screen.getByTestId('player-viewport'));
    expect(document.fullscreenElement).toBeNull();
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('HUD traz seek com faixa de buffer, ±10s, volume, mudo e faixas', () => {
    renderPanel(
      makeState({
        positionSec: 600,
        durationSec: 3600,
        bufferedAheadSec: 300,
        tracks: [
          { id: 1, type: 'audio', title: 'Áudio PT-BR', selected: true },
          { id: 2, type: 'sub', title: 'Legenda PT', selected: false },
        ],
      }),
    );
    enterFullscreen();

    // Faixa de buffer presente na seek do HUD.
    const band = screen.getByTestId('hud-seek-buffer-band');
    expect(Number.parseFloat((band as HTMLElement).style.width)).toBeCloseTo(
      (300 / 3600) * 100,
      3,
    );

    expect(screen.getByTestId('hud-seek-slider')).toBeInTheDocument();
    expect(screen.getByTestId('hud-seek-back-btn')).toBeInTheDocument();
    expect(screen.getByTestId('hud-seek-forward-btn')).toBeInTheDocument();
    expect(screen.getByTestId('hud-play-btn')).toHaveAttribute('aria-label', 'Pausar (Espaço)');
    expect(screen.getByTestId('hud-volume-slider')).toBeInTheDocument();
    expect(screen.getByTestId('hud-mute-toggle')).toBeInTheDocument();
    // Faixas: botão de ícone que abre o popover (sem <select> largos).
    expect(screen.getByTestId('hud-tracks-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('hud-tracks-btn'));
    expect(screen.getByTestId('hud-tracks-menu')).toBeInTheDocument();
    expect(screen.getByTestId('hud-audio-track-option-1')).toBeInTheDocument();
    expect(screen.getByTestId('hud-sub-track-option-2')).toBeInTheDocument();
  });

  it('no HUD o menu de faixas flui como linha da barra (a faixa inferior expande, não abre fora da tela)', () => {
    renderPanel(
      makeState({
        tracks: [{ id: 1, type: 'audio', title: 'Áudio PT-BR', selected: true }],
      }),
    );
    enterFullscreen();
    fireEvent.click(screen.getByTestId('hud-tracks-btn'));
    const menu = screen.getByTestId('hud-tracks-menu');
    // Linha própria da barra unificada: o wrapper .tracks-menu-row (flex
    // 0 0 100% + justify-content flex-end) ocupa a linha inteira e o menu
    // (.tracks-menu-flow, position: static) flui dentro dele — a faixa
    // inferior dockada expande e a viewport encolhe; o popover absoluto para
    // BAIXO abriria fora da tela na borda inferior do monitor.
    expect(menu).toHaveClass('tracks-menu-flow');
    const row = menu.parentElement;
    expect(row).toHaveClass('tracks-menu-row');
    expect(row?.parentElement).toHaveClass('player-controls');
    // O menu não fica dentro do wrap do botão (que só ancora o popover do painel).
    expect(menu.closest('.tracks-wrap')).toBeNull();
  });

  it('hud-exit-btn permanece habilitado após Parar em tela cheia (idle)', () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const { rerender } = render(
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
      />,
    );
    enterFullscreen();
    // Parar com a tela cheia aberta: status idle, mas o botão de sair do HUD
    // é testid essencial e precisa continuar habilitado.
    rerender(
      <PlayerPanel
        bridge={bridge}
        selected={ITEM}
        state={makeState({ status: 'idle', currentItemId: null })}
        diagnostics={DIAGNOSTICS}
        onDiagnostics={vi.fn()}
        theater={false}
        onToggleTheater={vi.fn()}
        playSignal={null}
        fullscreenToggleRef={{ current: null }}
      />,
    );
    const exitBtn = screen.getByTestId('hud-exit-btn');
    expect(exitBtn).toBeEnabled();
    fireEvent.click(exitBtn);
    expect(document.fullscreenElement).toBeNull();
  });

  it('controles do HUD acionam o bridge (pausar, ±10s, mudo)', async () => {
    const bridge = renderPanel(makeState());
    const pauseSpy = vi.spyOn(bridge.player, 'pause');
    const seekSpy = vi.spyOn(bridge.player, 'seek');
    const muteSpy = vi.spyOn(bridge.player, 'setMuted');
    enterFullscreen();

    fireEvent.click(screen.getByTestId('hud-play-btn'));
    expect(pauseSpy).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('hud-seek-forward-btn'));
    fireEvent.click(screen.getByTestId('hud-seek-back-btn'));
    expect(seekSpy).toHaveBeenNthCalledWith(1, 10, 'relative');
    expect(seekSpy).toHaveBeenNthCalledWith(2, -10, 'relative');

    fireEvent.click(screen.getByTestId('hud-mute-toggle'));
    expect(muteSpy).toHaveBeenCalledWith(true);
  });

  it('selo "Ao vivo" aparece no HUD quando seekable=false', () => {
    renderPanel(makeState({ seekable: false, durationSec: null }));
    enterFullscreen();
    expect(screen.getByTestId('hud-live')).toHaveTextContent('Ao vivo');
    expect(screen.queryByTestId('hud-seek-slider')).not.toBeInTheDocument();
  });

  it('tecla no stage volta a mostrar o HUD após o auto-hide', () => {
    renderPanel(makeState());
    enterFullscreen();
    advanceHudTimers(3000);
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('player-stage'));
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();
    // O auto-hide volta a contar e esconde de novo após 3s sem interação.
    advanceHudTimers(3000);
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('foco dentro do stage segura o HUD visível (focus-within)', () => {
    renderPanel(makeState());
    enterFullscreen();

    // Tabulando em um controle do HUD: o foco borbulha até o stage e segura
    // o HUD mesmo após 5s.
    fireEvent.focus(screen.getByTestId('hud-play-btn'));
    advanceHudTimers(5000);
    expect(screen.getByTestId('hud-bottom')).toBeInTheDocument();

    // Saiu do foco: o auto-hide volta a contar e esconde após 3s.
    fireEvent.blur(screen.getByTestId('hud-play-btn'));
    advanceHudTimers(3000);
    expect(screen.queryByTestId('hud-bottom')).not.toBeInTheDocument();
  });

  it('sair do fullscreen limpa o timer de auto-hide pendente', () => {
    renderPanel(makeState());
    enterFullscreen();
    fireEvent.click(screen.getByTestId('hud-exit-btn'));
    // Sem timer pendente: avançar não deve lançar nem recriar o HUD.
    advanceHudTimers(10_000);
    expect(screen.queryByTestId('hud-top')).not.toBeInTheDocument();
    expect(screen.getByTestId('player-stage')).not.toHaveClass('fullscreen');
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
