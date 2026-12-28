import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';

const TOTAL_ITEMS = 10_500;

beforeEach(() => {
  resetBridgeForTests();
  window.iptvApi = createMockBridge({ itemCount: TOTAL_ITEMS, onlyCategory: 'live' });
});

describe('catálogo virtualizado', () => {
  it('renderiza 10.000+ itens sem montar 10k nós na DOM', async () => {
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent('10.500 itens');
    });

    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(document.querySelectorAll('[data-testid="catalog-row"]').length).toBe(rows.length);
  });

  it('virtualiza ao rolar: novas linhas entram e antigas saem da DOM', async () => {
    render(<App />);

    const firstRow = (await screen.findAllByTestId('catalog-row'))[0]!;
    const firstTitle = firstRow.querySelector('.item-title')?.textContent;
    expect(firstTitle).toBeTruthy();

    const scroller = screen.getByTestId('catalog-scroll');
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 });
    scroller.scrollTop = 5_000;
    fireEvent.scroll(scroller);
    triggerResizeObservers();

    await waitFor(() => {
      const rows = screen.getAllByTestId('catalog-row');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThan(100);
      const titles = rows.map((row) => row.querySelector('.item-title')?.textContent);
      expect(titles).not.toContain(firstTitle);
    });
  });

  it('seleciona item ao clicar e reflete no painel do player', async () => {
    render(<App />);

    const row = (await screen.findAllByTestId('catalog-row'))[0]!;
    const title = within(row).getByText(/Canal/).textContent ?? '';
    fireEvent.click(row);

    await waitFor(() => {
      expect(screen.getByTestId('player-now')).toHaveTextContent(title);
    });
  });
});