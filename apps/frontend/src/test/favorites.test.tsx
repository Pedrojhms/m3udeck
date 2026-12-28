import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';

beforeEach(() => {
  resetBridgeForTests();
  window.iptvApi = createMockBridge();
});

describe('favoritos', () => {
  it('alterna favorito com feedback imediato e reflete na seção Favoritos', async () => {
    const user = userEvent.setup();
    render(<App />);

    const firstRow = (await screen.findAllByTestId('catalog-row'))[0]!;
    const title = firstRow.querySelector('.item-title')?.textContent ?? '';
    expect(title.length).toBeGreaterThan(0);

    const favButton = within(firstRow).getByRole('button', { name: /Adicionar .* aos favoritos/ });
    expect(favButton).toHaveAttribute('aria-pressed', 'false');

    await user.click(favButton);

    await waitFor(() => {
      expect(within(firstRow).getByRole('button', { name: /Remover .* dos favoritos/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });

    await user.click(screen.getByRole('button', { name: /Favoritos/ }));
    await screen.findByRole('heading', { name: 'Favoritos' });
    await screen.findAllByTestId('catalog-row');
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it('desfavoritar na aba Favoritos remove o item e decrementa a contagem', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await user.click(screen.getByRole('button', { name: /Favoritos/ }));
    await screen.findByRole('heading', { name: 'Favoritos' });

    const rows = await screen.findAllByTestId('catalog-row');
    const countBefore = screen.getByTestId('catalog-count').textContent;
    const firstTitle = rows[0]!.querySelector('.item-title')?.textContent ?? '';
    expect(firstTitle.length).toBeGreaterThan(0);

    await user.click(within(rows[0]!).getByRole('button', { name: /Remover .* dos favoritos/ }));

    await waitFor(() => {
      expect(screen.queryByText(firstTitle)).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('catalog-count').textContent).not.toBe(countBefore);
  });
});