import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineDiagnostics, MediaItem, PlayerState, PlayerStatus } from '@m3udeck/contracts';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { PlayerPanel } from '../components/PlayerPanel.js';

// O Vitest substitui imports .css por string vazia (css: false), então o
// conteúdo bruto do stylesheet é lido via fs para as asserções de layout.
// (import.meta.url não é file: URL no ambiente do Vitest; o cwd é apps/frontend.)
const stylesRaw = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf-8');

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
    <PlayerPanel bridge={bridge} selected={selected} state={state} diagnostics={DIAGNOSTICS} onDiagnostics={vi.fn()} />,
  );
  return bridge;
}

/** Extrai o corpo de uma regra CSS do arquivo bruto (testes de layout). */
function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = stylesRaw.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
}

beforeEach(() => {
  resetBridgeForTests();
});

describe('rótulos PT-BR dos estados do player', () => {
  const LABELS: Array<[PlayerStatus, string]> = [
    ['idle', 'Pronto'],
    ['loading', 'Carregando…'],
    ['buffering', 'Bufferizando…'],
    ['playing', 'Reproduzindo'],
    ['paused', 'Pausado'],
    ['ended', 'Finalizado'],
    ['error', 'Erro'],
    ['missing_binary', 'Motor não configurado'],
  ];

  it.each(LABELS)('status %s mostra o rótulo "%s"', (status, label) => {
    renderPanel(makeState({ status, errorMessage: status === 'error' ? 'Falha' : null }));
    expect(screen.getByTestId('player-status')).toHaveTextContent(label);
  });

  it('nenhum código cru (IDLE, PLAYING, …) aparece no selo de estado', () => {
    renderPanel(makeState({ status: 'playing' }));
    const badge = screen.getByTestId('player-status');
    expect(badge.textContent).not.toMatch(
      /IDLE|LOADING|PLAYING|PAUSED|BUFFERING|ENDED|ERROR|MISSING_BINARY/,
    );
  });
});

describe('barra de estado, selo Ao vivo e relógio', () => {
  it('selo "Ao vivo" fica na mesma barra do selo de estado', () => {
    renderPanel(makeState({ status: 'playing', durationSec: null, seekable: false }));
    const bar = screen.getByTestId('player-status-bar');
    expect(bar).toContainElement(screen.getByTestId('player-status'));
    expect(bar).toContainElement(screen.getByTestId('player-live'));
    expect(bar).toHaveAttribute('role', 'status');
    expect(bar).toHaveAttribute('aria-live', 'polite');
  });

  it('relógio oculto sem mídia ativa (idle)', () => {
    renderPanel(makeState({ status: 'idle' }));
    expect(screen.queryByTestId('player-time')).not.toBeInTheDocument();
  });

  it('relógio oculto em live sem duração (!seekEnabled)', () => {
    renderPanel(makeState({ status: 'playing', durationSec: null, seekable: false }));
    expect(screen.queryByTestId('player-time')).not.toBeInTheDocument();
  });

  it('relógio visível com mídia ativa e duração', () => {
    renderPanel(makeState({ status: 'playing', positionSec: 125 }));
    expect(screen.getByTestId('player-time')).toHaveTextContent('2:05 / 1:00:00');
  });

  it('relógio fora da região viva: role=status anuncia só mudanças de estado', () => {
    renderPanel(makeState({ status: 'playing', positionSec: 125 }));
    const bar = screen.getByTestId('player-status-bar');
    const time = screen.getByTestId('player-time');
    // O motor emite a cada segundo inteiro; dentro de role=status (aria-atomic
    // implícito) o relógio seria anunciado a cada tick.
    expect(bar.contains(time)).toBe(false);
    // Mesma linha visual: os dois vivem no wrapper da barra de estado.
    const row = screen.getByTestId('player-status-row');
    expect(row).toContainElement(bar);
    expect(row).toContainElement(time);
  });
});

describe('viewport vazia', () => {
  it('idle mostra o placeholder amigável dentro da caixa do player', () => {
    renderPanel(makeState({ status: 'idle' }));
    const placeholder = screen.getByTestId('viewport-placeholder');
    expect(placeholder).toHaveTextContent(
      'Selecione um item no catálogo — duplo clique ou Enter para reproduzir',
    );
    expect(screen.getByTestId('player-viewport')).toContainElement(placeholder);
  });

  it('error também mostra o placeholder', () => {
    renderPanel(makeState({ status: 'error', errorMessage: 'Falha' }));
    expect(screen.getByTestId('viewport-placeholder')).toBeInTheDocument();
  });

  it('com mídia tocando não há placeholder', () => {
    renderPanel(makeState({ status: 'playing' }));
    expect(screen.queryByTestId('viewport-placeholder')).not.toBeInTheDocument();
  });
});

describe('controles sem overflow e estados desabilitados', () => {
  it('a barra de controles agrupa o play unificado, parar e tela cheia', () => {
    renderPanel(makeState({ status: 'playing' }));
    const controls = screen.getByTestId('player-controls');
    for (const testid of ['play-btn', 'stop-btn', 'fullscreen-btn']) {
      expect(controls).toContainElement(screen.getByTestId(testid));
    }
    // Ícones sem rótulo de texto: a ação vem do aria-label PT-BR + atalho.
    expect(screen.getByTestId('play-btn')).toHaveAttribute('aria-label', 'Pausar (Espaço)');
    expect(screen.getByTestId('stop-btn')).toHaveAttribute('aria-label', 'Parar');
    expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-label', 'Ativar tela cheia');
  });

  it('botões de ícone têm área clicável ≥ 36×36 e a barra quebra linha sem cortar', () => {
    expect(ruleBody('.player-controls')).toMatch(/flex-wrap:\s*wrap/);
    expect(ruleBody('.icon-btn')).toMatch(/width:\s*36px/);
    expect(ruleBody('.icon-btn')).toMatch(/height:\s*36px/);
    expect(ruleBody('.icon-btn')).toMatch(/min-width:\s*36px/);
  });

  it('Reproduzir e Tela cheia desabilitados quando o motor falta', () => {
    const bridge = createMockBridge({ engineAvailable: false });
    render(
      <PlayerPanel
        bridge={bridge}
        selected={ITEM}
        state={makeState({ status: 'missing_binary' })}
        diagnostics={{ ...DIAGNOSTICS, available: false, binaryPath: null, version: null }}
        onDiagnostics={vi.fn()}
      />,
    );
    expect(screen.getByTestId('play-btn')).toBeDisabled();
    expect(screen.getByTestId('fullscreen-btn')).toBeDisabled();
  });

  it('Tela cheia desabilitada sem mídia ativa (idle)', () => {
    renderPanel(makeState({ status: 'idle' }));
    expect(screen.getByTestId('fullscreen-btn')).toBeDisabled();
  });
});

describe('erros próximos da ação', () => {
  it('falha ao clicar Reproduzir mostra o erro logo abaixo dos controles', async () => {
    const user = userEvent.setup();
    const bridge = createMockBridge({ engineAvailable: true });
    // O mock real emite estado de erro; aqui a promise rejeita como no backend
    // quando o play falha, exercitando o erro de ação junto dos controles.
    vi.spyOn(bridge.player, 'play').mockRejectedValue(new Error('Stream caiu ao abrir'));
    window.iptvApi = bridge;
    render(<App />);

    const [row] = await screen.findAllByTestId('catalog-row');
    await user.click(row!);
    await user.click(screen.getByTestId('play-btn'));

    const error = await screen.findByTestId('player-action-error');
    expect(error).toHaveTextContent('Stream caiu ao abrir');
    // O erro fica depois da barra de controles (próximo da ação, não no rodapé).
    const controls = screen.getByTestId('player-controls');
    expect(
      controls.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('volume recusado pelo motor mostra feedback junto dos controles', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    vi.spyOn(bridge.player, 'setVolume').mockRejectedValue(new Error('Motor recusou o volume'));
    render(<PlayerPanel bridge={bridge} selected={ITEM} state={makeState()} diagnostics={DIAGNOSTICS} onDiagnostics={vi.fn()} />);

    const slider = screen.getByTestId('volume-slider');
    fireEvent.change(slider, { target: { value: '40' } });
    fireEvent.pointerUp(slider);

    const error = await screen.findByTestId('player-action-error');
    expect(error).toHaveTextContent('Motor recusou o volume');
  });

  it('falha do restore automático com motor ok aparece junto de engine-source', async () => {
    const user = userEvent.setup();
    const bridge = createMockBridge({ engineAvailable: true });
    vi.spyOn(bridge.player, 'setBinaryPath').mockRejectedValue(new Error('Falha ao restaurar'));
    render(
      <PlayerPanel
        bridge={bridge}
        selected={ITEM}
        state={makeState()}
        diagnostics={{
          ...DIAGNOSTICS,
          source: 'configured',
          configuredPath: 'C:\\Tools\\mpv\\mpv.exe',
        }}
        onDiagnostics={vi.fn()}
      />,
    );
    // Motor saudável + caminho customizado: o bloco engine-source é visível e
    // o aviso missing_binary não existe — o erro não pode sumir.
    expect(screen.getByTestId('engine-source')).toBeInTheDocument();
    await user.click(screen.getByTestId('restore-auto-btn'));
    const error = await screen.findByTestId('player-binary-error');
    expect(error).toHaveTextContent('Falha ao restaurar');
    // Erro logo abaixo do bloco engine-source (junto da ação).
    const source = screen.getByTestId('engine-source');
    expect(
      source.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe('volume com controle local durante o arraste', () => {
  it('só chama setVolume no commit (release), não a cada pixel', () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const spy = vi.spyOn(bridge.player, 'setVolume');
    render(<PlayerPanel bridge={bridge} selected={ITEM} state={makeState()} diagnostics={DIAGNOSTICS} onDiagnostics={vi.fn()} />);

    const slider = screen.getByTestId('volume-slider');
    fireEvent.change(slider, { target: { value: '30' } });
    fireEvent.change(slider, { target: { value: '55' } });
    expect(spy).not.toHaveBeenCalled();
    expect(slider).toHaveValue('55');

    fireEvent.pointerUp(slider);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(55);
  });
});

describe('fluxo mpv limpo', () => {
  it('aviso traz a URL oficial dos builds Windows como texto copiável (sem link clicável)', async () => {
    window.iptvApi = createMockBridge({ engineAvailable: false });
    render(<App />);
    await screen.findByTestId('missing-binary-warning');
    const url = screen.getByTestId('mpv-download-url');
    expect(url).toHaveTextContent('https://mpv.io/installation');
    // Sem <a>: o backend não tem setWindowOpenHandler e uma janela nova
    // herdaria o preload, expondo a bridge iptvApi à origem remota.
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('escolher mpv.exe já re-diagnostica; "Verificar novamente" é secundário', async () => {
    const user = userEvent.setup();
    window.iptvApi = createMockBridge({ engineAvailable: false });
    render(<App />);
    await screen.findByTestId('missing-binary-warning');

    // Sem passo redundante de confirmação: o aviso não traz botão "Confirmar".
    expect(screen.queryByRole('button', { name: /confirmar/i })).not.toBeInTheDocument();
    const reDiagnose = screen.getByTestId('re-diagnose-btn');
    expect(reDiagnose).toHaveClass('secondary');

    await user.click(screen.getByTestId('pick-binary-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });
  });

  it('diagnóstico não repete o motivo já visível no aviso', async () => {
    window.iptvApi = createMockBridge({ engineAvailable: false });
    render(<App />);
    await screen.findByTestId('missing-binary-warning');
    const diag = screen.getByTestId('diagnostics-info');
    expect(diag).toHaveTextContent('Nenhum caminho configurado.');
    expect(diag.textContent).not.toMatch(/não encontrado/);
  });

  it('botão "Escolher mpv.exe…" não quebra em duas linhas (CSS nowrap)', () => {
    expect(ruleBody('.player-warning-actions button')).toMatch(/white-space:\s*nowrap/);
    expect(ruleBody('.player-warning-actions button')).toMatch(/min-width:\s*max-content/);
  });
});

describe('banner de atualização inline', () => {
  it('banner e erro de update não usam position: fixed', () => {
    expect(ruleBody('.update-banner')).not.toMatch(/position:\s*fixed/);
    expect(ruleBody('.update-error')).not.toMatch(/position:\s*fixed/);
    // M5-D: o banner vive FORA do grid — faixa flex própria no wrapper
    // .app-body; o .app-shell é linha única 1fr e toma a altura restante.
    expect(ruleBody('.app-body')).toMatch(/flex-direction:\s*column/);
    expect(ruleBody('.app-shell')).toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\)/);
    expect(ruleBody('.app-shell')).toMatch(/flex:\s*1 1 auto/);
    expect(ruleBody('.update-banner')).not.toMatch(/grid-column/);
  });

  it('banner renderiza como primeira faixa do .app-body, acima do .app-shell', async () => {
    window.iptvApi = createMockBridge({
      engineAvailable: true,
      updateAvailable: true,
      updateVersion: '0.2.0',
    });
    render(<App />);
    const banner = await screen.findByTestId('update-banner');
    const bannerParent = banner.parentElement;
    expect(bannerParent).not.toBeNull();
    expect(bannerParent!.className).toContain('app-body');
    // Irmão anterior do grid: a ausência do banner não reserva linha no grid.
    const shell = bannerParent!.querySelector('.app-shell');
    expect(shell).not.toBeNull();
    expect(banner.compareDocumentPosition(shell!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('ajustes finos', () => {
  it('linha selecionada usa faixa lateral de 3px sem deslocar conteúdo (box-shadow inset)', () => {
    const selected = ruleBody('.item-row.selected');
    expect(selected).toMatch(/box-shadow:\s*inset\s+3px/);
    expect(selected).not.toMatch(/border-left/);
  });
});