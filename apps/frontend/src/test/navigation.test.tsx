import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';

function useBridge(): void {
  window.iptvApi = createMockBridge();
}

beforeEach(() => {
  resetBridgeForTests();
  useBridge();
});

describe('navegação por categoria', () => {
  it('abre em Canais ao vivo e alterna entre seções', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    expect(screen.getByRole('heading', { name: 'Canais ao vivo' })).toBeInTheDocument();
    const liveRows = screen.getAllByTestId('catalog-row');
    expect(liveRows.length).toBeGreaterThan(0);
    for (const row of liveRows) {
      expect(row).toHaveAttribute('data-category', 'live');
    }

    await user.click(screen.getByRole('button', { name: /Filmes/ }));
    await screen.findByRole('heading', { name: 'Filmes' });
    const movieRows = screen.getAllByTestId('catalog-row');
    expect(movieRows.length).toBeGreaterThan(0);
    for (const row of movieRows) {
      expect(row).toHaveAttribute('data-category', 'movie');
    }

    await user.click(screen.getByRole('button', { name: /Séries/ }));
    await screen.findByRole('heading', { name: 'Séries' });
    const seriesRows = screen.getAllByTestId('catalog-row');
    expect(seriesRows.length).toBeGreaterThan(0);
    for (const row of seriesRows) {
      expect(row).toHaveAttribute('data-category', 'series');
    }

    // seriesMeta (nome da série + T01E01) deve aparecer organizado na seção Séries.
    const meta = seriesRows[0]!.querySelector('.item-series')?.textContent ?? '';
    expect(meta).toMatch(/T\d{2}E\d{2}/);
    expect(meta.length).toBeGreaterThan('T01E01'.length);
  });

  it('mostra apenas favoritos na seção Favoritos', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await user.click(screen.getByRole('button', { name: /Favoritos/ }));

    await screen.findByRole('heading', { name: 'Favoritos' });
    await screen.findAllByTestId('catalog-row');
    const favoriteRows = screen.getAllByTestId('catalog-row');
    expect(favoriteRows.length).toBeGreaterThan(0);
    for (const row of favoriteRows) {
      expect(row).toHaveAttribute('data-favorite', 'true');
    }
  });

  it('abre a gestão de playlists', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Gerenciar Playlists/ }));
    expect(screen.getByTestId('add-form')).toBeInTheDocument();
    expect(screen.getByTestId('source-list')).toBeInTheDocument();
  });
});