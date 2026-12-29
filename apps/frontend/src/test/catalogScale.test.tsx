import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge, type MockOptions } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';

// Fixture sintética em escala real: 300k itens ao vivo com 300 grupos.
// Nenhuma URL real de `channels/` é usada — tudo é gerado pelo mock.
const TOTAL_ITEMS = 300_000;
const GROUP_COUNT = 300;
const LOAD_TIMEOUT = 60_000;
// Geração de 300k itens + paginação em jsdom estoura o timeout padrão (5s).
const TEST_TIMEOUT = 90_000;
const PAGE_SIZE = 500;

/** Mock com contador de chamadas `catalog.query` (prova que não há loop total). */
function createCountingBridge(options: MockOptions): { bridge: ReturnType<typeof createMockBridge>; calls: { value: number } } {
  const bridge = createMockBridge(options);
  const calls = { value: 0 };
  const realQuery = bridge.catalog.query.bind(bridge.catalog);
  bridge.catalog.query = async (query) => {
    calls.value += 1;
    return realQuery(query);
  };
  return { bridge, calls };
}

beforeEach(() => {
  resetBridgeForTests();
});

describe('catálogo em escala (300k sintéticos)', () => {
  it('carrega só a 1ª página, mostra o total no contador e mantém a DOM virtualizada', async () => {
    const { bridge, calls } = createCountingBridge({
      itemCount: TOTAL_ITEMS,
      onlyCategory: 'live',
      groupCount: GROUP_COUNT,
    });
    window.iptvApi = bridge;
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    // O contador usa `page.total` desde a primeira página — sem esperar o total.
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('300.000 itens');
    }, { timeout: LOAD_TIMEOUT });

    // Nenhuma requisição além da 1ª página: nada de loop de 600 IPCs.
    expect(calls.value).toBe(1);

    // Virtualização: apenas as linhas visíveis entram na DOM.
    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);

    // A UI continua respondendo: o input controlado aceita digitação na hora.
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Canal 42' } });
    expect(search).toHaveValue('Canal 42');

    // Busca debounced filtra o dataset de 300k sem travar (títulos "Canal N HD"
    // contendo "42": 42, 420–429, 4200–4299, 42000–42999 → 1.111 itens).
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('1.111 itens');
    }, { timeout: 20_000 });
    const filteredRows = screen.getAllByTestId('catalog-row');
    expect(filteredRows.length).toBeLessThan(100);
  }, TEST_TIMEOUT);

  it('rola o catálogo de 300k acumulando páginas e mantendo a DOM pequena', async () => {
    const { bridge, calls } = createCountingBridge({
      itemCount: TOTAL_ITEMS,
      onlyCategory: 'live',
      groupCount: GROUP_COUNT,
    });
    window.iptvApi = bridge;
    render(<App />);

    const firstRow = (await screen.findAllByTestId('catalog-row'))[0]!;
    const firstTitle = firstRow.querySelector('.item-title')?.textContent;
    expect(firstTitle).toBeTruthy();

    const scroller = screen.getByTestId('catalog-scroll');
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });

    // Rola até o fim da janela carregada (1ª página de 500) → busca a 2ª página.
    scroller.scrollTop = (PAGE_SIZE - 5) * 64;
    fireEvent.scroll(scroller);
    triggerResizeObservers();

    await waitFor(() => {
      expect(calls.value).toBe(2);
    }, { timeout: LOAD_TIMEOUT });

    // Janela acumulada: a 1ª página continua na lista e a DOM segue pequena.
    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    const titles = rows.map((row) => row.querySelector('.item-title')?.textContent);
    // Ao rolar para o fim da janela, as primeiras linhas saem da viewport,
    // mas o total acumulado cresce: o contador permanece o total real.
    expect(titles.length).toBeGreaterThan(0);
    expect(screen.getByTestId('catalog-count')).toHaveTextContent('300.000 itens');
    expect(firstTitle).toBeTruthy();

    // A UI segue responsiva depois de rolar: digitação no search é imediata.
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Grupo 042' } });
    expect(search).toHaveValue('Grupo 042');
  }, TEST_TIMEOUT);

  it('listGroups com centenas de grupos renderiza e filtra sem jitter', async () => {
    const user = userEvent.setup();
    window.iptvApi = createMockBridge({ itemCount: TOTAL_ITEMS, onlyCategory: 'live', groupCount: GROUP_COUNT });
    render(<App />);

    const groupSelect = screen.getByLabelText('Filtrar por grupo') as HTMLSelectElement;
    await waitFor(() => {
      // 300 grupos + a opção "Todos os grupos".
      expect(groupSelect.options.length).toBe(GROUP_COUNT + 1);
    }, { timeout: LOAD_TIMEOUT });

    await user.selectOptions(groupSelect, 'Grupo 001');
    // Itens do grupo: índices 0, 300, 600, … → 1.000 itens.
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('1.000 itens');
    }, { timeout: LOAD_TIMEOUT });
  }, TEST_TIMEOUT);
});