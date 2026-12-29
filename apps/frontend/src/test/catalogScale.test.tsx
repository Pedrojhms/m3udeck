import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';

// Fixture sintética em escala real: 300k itens ao vivo com 300 grupos.
// Nenhuma URL real de `channels/` é usada — tudo é gerado pelo mock.
const TOTAL_ITEMS = 300_000;
const GROUP_COUNT = 300;
const LOAD_TIMEOUT = 60_000;
// Geração de 300k itens + paginação em jsdom estoura o timeout padrão (5s).
const TEST_TIMEOUT = 90_000;

beforeEach(() => {
  resetBridgeForTests();
  window.iptvApi = createMockBridge({
    itemCount: TOTAL_ITEMS,
    onlyCategory: 'live',
    groupCount: GROUP_COUNT,
  });
});

describe('catálogo em escala (300k sintéticos)', () => {
  it('carrega 300k itens mantendo a DOM virtualizada e a busca responsiva', async () => {
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('300.000 itens');
    }, { timeout: LOAD_TIMEOUT });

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

  it('rola o catálogo de 300k mantendo a DOM pequena', async () => {
    render(<App />);

    const firstRow = (await screen.findAllByTestId('catalog-row'))[0]!;
    const firstTitle = firstRow.querySelector('.item-title')?.textContent;
    expect(firstTitle).toBeTruthy();

    const scroller = screen.getByTestId('catalog-scroll');
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });
    scroller.scrollTop = 150_000 * 64; // meio do catálogo de 300k
    fireEvent.scroll(scroller);
    triggerResizeObservers();

    await waitFor(() => {
      const rows = screen.getAllByTestId('catalog-row');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(100);
      const titles = rows.map((row) => row.querySelector('.item-title')?.textContent);
      expect(titles).not.toContain(firstTitle);
    }, { timeout: LOAD_TIMEOUT });

    // A UI segue responsiva depois de rolar: digitação no search é imediata.
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Grupo 042' } });
    expect(search).toHaveValue('Grupo 042');
  }, TEST_TIMEOUT);

  it('listGroups com centenas de grupos renderiza e filtra sem jitter', async () => {
    const user = userEvent.setup();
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