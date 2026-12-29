import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge, type MockOptions } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';

interface CountingBridge {
  bridge: ReturnType<typeof createMockBridge>;
  calls: { value: number };
  /** Delay (ms) aplicado a cada chamada `catalog.query`, na ordem (0 = imediato). */
  delays: number[];
}

/**
 * Mock com contador de chamadas e delays programáveis por chamada — permite
 * forçar respostas fora de ordem para provar o descarte de requisições antigas.
 */
function createCountingBridge(options: MockOptions, delays: number[] = []): CountingBridge {
  const bridge = createMockBridge(options);
  const calls = { value: 0 };
  const realQuery = bridge.catalog.query.bind(bridge.catalog);
  bridge.catalog.query = async (query) => {
    const index = calls.value;
    calls.value += 1;
    const delay = delays[index] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    return realQuery(query);
  };
  return { bridge, calls, delays };
}

function scrollToBottom(scroller: HTMLElement): void {
  const sizer = scroller.querySelector<HTMLElement>('.catalog-sizer');
  const height = sizer ? Number.parseFloat(sizer.style.height) || 0 : 0;
  scroller.scrollTop = Math.max(0, height - 600);
  fireEvent.scroll(scroller);
  triggerResizeObservers();
}

beforeEach(() => {
  resetBridgeForTests();
});

describe('paginação do catálogo (1ª página + scroll infinito)', () => {
  it('renderiza só a 1ª página e o contador mostra o total desde o início', async () => {
    const { bridge, calls } = createCountingBridge({ itemCount: 1_200, onlyCategory: 'live' });
    window.iptvApi = bridge;
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('1.200 itens');
    });

    // Uma única requisição (1ª página de 500): nenhum loop total de 3 páginas.
    expect(calls.value).toBe(1);
    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
  });

  it('scroll infinito acumula as páginas até o fim sem crescer a DOM', async () => {
    const { bridge, calls } = createCountingBridge({ itemCount: 1_200, onlyCategory: 'live' });
    window.iptvApi = bridge;
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    const scroller = screen.getByTestId('catalog-scroll');
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });

    // 1.200 itens → 3 páginas de 500. Rola até o fim da janela acumulada.
    scrollToBottom(scroller);
    await waitFor(() => {
      expect(calls.value).toBe(2);
    });
    scrollToBottom(scroller);
    await waitFor(() => {
      expect(calls.value).toBe(3);
    });

    // Última página parcial (200 itens): hasMore=false, nenhuma chamada órfã.
    scrollToBottom(scroller);
    await waitFor(() => {
      expect(screen.queryByTestId('catalog-loading-more')).toBeNull();
    });
    expect(calls.value).toBe(3);

    // Contador permanece o total real e a DOM segue virtualizada.
    expect(screen.getByTestId('catalog-count')).toHaveTextContent('1.200 itens');
    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBeLessThan(100);
  });

  it('troca rápida de filtro descarta respostas obsoletas e não deixa requests órfãos', async () => {
    const user = userEvent.setup();
    // Chamada inicial (sem filtro) imediata; 2ª (grupo A) atrasada 250ms; 3ª
    // (grupo B) imediata: a resposta de A chega depois de B e precisa ser
    // descartada pelo token de sequência.
    const { bridge, calls } = createCountingBridge({ itemCount: 1_200, onlyCategory: 'live' }, [0, 250, 0]);
    window.iptvApi = bridge;
    render(<App />);

    const groupSelect = screen.getByLabelText('Filtrar por grupo') as HTMLSelectElement;
    await waitFor(() => {
      expect(groupSelect.options.length).toBeGreaterThan(2);
    });

    // Lê o total de cada grupo pelo rótulo "Nome (N)" das opções.
    const optionA = groupSelect.options[1]!;
    const optionB = groupSelect.options[2]!;
    const totalA = Number.parseInt(optionA.textContent?.match(/\((\d+)\)/)?.[1] ?? '0', 10);
    const totalB = Number.parseInt(optionB.textContent?.match(/\((\d+)\)/)?.[1] ?? '0', 10);
    expect(totalA).toBeGreaterThan(0);
    expect(totalB).toBeGreaterThan(0);

    await user.selectOptions(groupSelect, optionA.value);
    await user.selectOptions(groupSelect, optionB.value);

    // A resposta atrasada de A chega depois, mas o contador já deve refletir B.
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent(`${totalB.toLocaleString('pt-BR')} itens`);
    });

    // Depois que tudo assenta: sem requisições órfãos e sem revertimento.
    await waitFor(() => {
      expect(calls.value).toBe(3);
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(calls.value).toBe(3);
    expect(screen.getByTestId('catalog-count')).toHaveTextContent(`${totalB.toLocaleString('pt-BR')} itens`);
  });
});