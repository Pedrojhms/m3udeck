import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';
import { PLAYER_WIDTH_STORAGE_KEY } from '../hooks/usePlayerWidth.js';

beforeEach(() => {
  resetBridgeForTests();
  window.localStorage.clear();
});

async function setup() {
  window.iptvApi = createMockBridge({ engineAvailable: true });
  const user = userEvent.setup();
  render(<App />);
  const [row] = await screen.findAllByTestId('catalog-row');
  return { user, row: row! };
}

/** Toca o primeiro item pelo botão ▶ da linha e aguarda o status 'playing'. */
async function playFirst(user: ReturnType<typeof userEvent.setup>, row: HTMLElement): Promise<void> {
  await user.click(within(row).getByTestId('row-play-btn'));
  await waitFor(() => {
    expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
  });
}

/** Tira o foco do elemento ativo para o atalho global não ser absorvido por um botão. */
function blurActive(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

describe('reprodução em 1 ação', () => {
  it('duplo clique na linha reproduz imediatamente', async () => {
    const { user, row } = await setup();
    await user.dblClick(row);
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    });
  });

  it('Enter no item selecionado reproduz imediatamente', async () => {
    const { user, row } = await setup();
    await user.click(row); // seleção simples continua selecionando
    expect(row).toHaveAttribute('aria-pressed', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    });
  });

  it('botão discreto ▶ da linha inicia a reprodução em 1 clique', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    expect(within(row).getByTestId('row-play-btn')).toBeInTheDocument();
  });

  it('clique simples continua apenas selecionando (não reproduz)', async () => {
    const { user, row } = await setup();
    await user.click(row);
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('player-status')).toHaveTextContent('idle');
  });
});

describe('atalhos de teclado globais', () => {
  it('Espaço pausa e retoma a mídia ativa', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard(' ');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('paused');
    });

    await user.keyboard(' ');
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    });
  });

  it('M alterna mudo', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('m');
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).toBeChecked();
    });

    await user.keyboard('m');
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).not.toBeChecked();
    });
  });

  it('F alterna tela cheia com mídia ativa', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('f');
    await waitFor(() => {
      expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'true');
    });

    await user.keyboard('f');
    await waitFor(() => {
      expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'false');
    });
  });

  it('←/→ retrocede/avança 10s quando seekable e ↑/↓ ajusta volume ±5%', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);
    blurActive();

    await user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue('10');
    });

    await user.keyboard('{ArrowLeft}');
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue('0');
    });

    await user.keyboard('{ArrowUp}');
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('85');
    });

    await user.keyboard('{ArrowDown}');
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('80');
    });
  });

  it('T alterna o Modo Teatro (recolhe catálogo e restaura)', async () => {
    const { user } = await setup();
    blurActive();

    await user.keyboard('t');
    expect(screen.queryByTestId('catalog-row')).not.toBeInTheDocument();
    expect(document.querySelector('.app-shell')).toHaveClass('theater');
    expect(screen.getByTestId('theater-btn')).toHaveAttribute('aria-pressed', 'true');

    await user.keyboard('t');
    await screen.findAllByTestId('catalog-row');
    expect(document.querySelector('.app-shell')).not.toHaveClass('theater');
  });

  it('nunca dispara com foco em input (busca do catálogo)', async () => {
    const { user, row } = await setup();
    await playFirst(user, row);

    const search = screen.getByLabelText('Buscar no catálogo');
    await user.click(search);
    await user.keyboard('m');
    // O 'm' foi digitado no campo; o mudo não mudou.
    expect(screen.getByTestId('mute-toggle')).not.toBeChecked();

    await user.keyboard(' ');
    // Espaço virou caractere do campo; a mídia continua tocando.
    expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    expect(search).toHaveValue('m ');
  });

  it('sem mídia ativa, Espaço/F/M não têm efeito', async () => {
    const { user } = await setup();
    blurActive();

    await user.keyboard(' ');
    await user.keyboard('f');
    await user.keyboard('m');
    expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('mute-toggle')).not.toBeChecked();
    expect(screen.getByTestId('player-status')).toHaveTextContent('idle');
  });
});

describe('divisor arrastável (largura do player)', () => {
  it('largura inicial confortável (440px) na coluna do player', async () => {
    await setup();
    const shell = document.querySelector<HTMLElement>('.app-shell');
    expect(shell!.style.gridTemplateColumns).toContain('440px');
  });

  it('arraste persiste a largura em localStorage e atualiza o grid ao vivo', async () => {
    await setup();
    const handle = screen.getByTestId('resize-handle');
    // jsdom: shell mede 900px de largura (stub de getBoundingClientRect).
    // largura = 900 - clientX - 6 (divisor).
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 460 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400 });

    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('494');
    });
    expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('494px');
  });

  it('limites min/max seguros: valores fora da faixa são contidos', async () => {
    await setup();
    const handle = screen.getByTestId('resize-handle');

    // 900 - 890 - 6 = 4 → contido no mínimo (320).
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 890 });
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: 890 });
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('320');
    });

    // 900 - 100 - 6 = 794 → contido no máximo (720).
    fireEvent.pointerDown(handle, { pointerId: 3, clientX: 100 });
    fireEvent.pointerUp(handle, { pointerId: 3, clientX: 100 });
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('720');
    });
  });

  it('setas no divisor ajustam a largura em passos de 16px e persistem', async () => {
    await setup();
    const handle = screen.getByTestId('resize-handle');
    fireEvent.keyDown(handle, { key: 'ArrowLeft' }); // 440 + 16
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('456');
    });
    fireEvent.keyDown(handle, { key: 'ArrowRight' }); // 456 - 16
    await waitFor(() => {
      expect(window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY)).toBe('440');
    });
  });

  it('largura persistida é reaplicada na próxima sessão', async () => {
    window.localStorage.setItem(PLAYER_WIDTH_STORAGE_KEY, '520');
    await setup();
    expect(document.querySelector<HTMLElement>('.app-shell')!.style.gridTemplateColumns).toContain('520px');
  });
});

describe('Modo Teatro e bounds do mpv', () => {
  it('botão Expandir recolhe o catálogo e o vídeo ocupa a área principal', async () => {
    const { user } = await setup();
    await user.click(screen.getByTestId('theater-btn'));

    expect(screen.queryByTestId('catalog-row')).not.toBeInTheDocument();
    expect(screen.queryByTestId('resize-handle')).not.toBeInTheDocument();
    expect(document.querySelector('.app-shell')).toHaveClass('theater');
    expect(screen.getByTestId('theater-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('theater-btn')).toHaveTextContent('Reduzir');

    await user.click(screen.getByTestId('theater-btn'));
    await screen.findAllByTestId('catalog-row');
    expect(screen.getByTestId('theater-btn')).toHaveTextContent('Expandir');
  });

  it('o bounds do viewport acompanha o resize no Modo Teatro', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(listener).toHaveBeenCalled();
    });

    // Simula a viewport maior no Modo Teatro (jsdom não tem layout real).
    const viewport = screen.getByTestId('player-viewport');
    viewport.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 1280,
        height: 720,
        right: 1280,
        bottom: 720,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    await user.click(screen.getByTestId('theater-btn'));
    triggerResizeObservers();

    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({ width: 1280, height: 720, visible: true }),
      );
    });
  });
});