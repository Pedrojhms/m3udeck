import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import type { CatalogQuery, IptvBridgeApi } from '@m3udeck/contracts';
import { createMockBridge } from '../api/mock.js';
import { App } from '../App.js';

/**
 * Bug #3 (parte FE): Favoritos/Recentes não têm categoria fixa e precisam de
 * filtro por categoria explícito; nas abas categorizadas (Canais/Filmes/
 * Séries) a categoria vem da própria aba e o seletor de grupo deve listar
 * todos os grupos daquela categoria. Rótulos: "Grupo" / "Categoria".
 */

function setupBridge(options?: Parameters<typeof createMockBridge>[0]): { bridge: IptvBridgeApi; queries: CatalogQuery[] } {
  const mock = createMockBridge(options);
  const queries: CatalogQuery[] = [];
  const bridge: IptvBridgeApi = {
    ...mock,
    catalog: {
      ...mock.catalog,
      query: (query) => {
        queries.push(query);
        return mock.catalog.query(query);
      },
    },
  };
  window.iptvApi = bridge;
  return { bridge, queries };
}

afterEach(cleanup);

describe('filtro por categoria', () => {
  it('Favoritos oferece filtro de categoria (Todas + Canais/Filmes/Séries) e mantém o de grupo', async () => {
    const user = userEvent.setup();
    setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Favoritos/ }));
    await screen.findByRole('heading', { name: 'Favoritos' });

    const categoryFilter = screen.getByLabelText('Categoria') as HTMLSelectElement;
    expect(within(categoryFilter).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Todas as categorias',
      'Canais',
      'Filmes',
      'Séries',
    ]);
    // O filtro de grupo continua presente na seção mista.
    expect(screen.getByLabelText('Grupo')).toBeInTheDocument();
  });

  it('Recentes oferece filtro de categoria', async () => {
    const user = userEvent.setup();
    setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Recentes/ }));
    await screen.findByRole('heading', { name: 'Recentes' });

    const categoryFilter = screen.getByLabelText('Categoria') as HTMLSelectElement;
    expect(within(categoryFilter).getAllByRole('option')).toHaveLength(4);
  });

  it('abas categorizadas (Canais/Filmes/Séries) não mostram o filtro de categoria', async () => {
    const user = userEvent.setup();
    setupBridge();
    render(<App />);

    // Aba inicial (Canais): sem filtro de categoria — a categoria é a própria aba.
    expect(screen.queryByLabelText('Categoria')).toBeNull();
    expect(screen.getByLabelText('Grupo')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Filmes/ }));
    await screen.findByRole('heading', { name: 'Filmes' });
    expect(screen.queryByLabelText('Categoria')).toBeNull();
  });

  it('em Favoritos, selecionar categoria filtra a consulta e a lista de grupos', async () => {
    const user = userEvent.setup();
    const { queries, bridge } = setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Favoritos/ }));
    await screen.findByRole('heading', { name: 'Favoritos' });

    const movieGroups = await bridge.catalog.listGroups('movie');
    const movieGroupNames = movieGroups.map((group) => group.name).sort();

    await user.selectOptions(screen.getByLabelText('Categoria'), 'movie');

    // A consulta passa a pedir category='movie' mantendo favoritesOnly.
    await waitFor(() => {
      const last = queries[queries.length - 1];
      expect(last).toMatchObject({ favoritesOnly: true, category: 'movie' });
    });

    // A lista de grupos passa a ser a da categoria escolhida.
    const groupFilter = screen.getByLabelText('Grupo') as HTMLSelectElement;
    await waitFor(() => {
      const values = [...groupFilter.options].map((option) => option.value).filter(Boolean).sort();
      expect(values).toEqual(movieGroupNames);
    });

    // Todos os itens listados são de filme (grupos de filme).
    await waitFor(() => {
      const rows = [...document.querySelectorAll('[data-testid=catalog-row]')];
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(movieGroupNames.some((name) => row.textContent?.includes(name))).toBe(true);
      }
    });
  });

  it('em Favoritos, filtro de categoria vazio (Todas) lista grupos de todas as categorias', async () => {
    const user = userEvent.setup();
    const { bridge } = setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Favoritos/ }));
    await screen.findByRole('heading', { name: 'Favoritos' });

    const allGroups = await bridge.catalog.listGroups(undefined);
    const expected = [...new Set(allGroups.map((group) => group.name))].sort();

    const groupFilter = screen.getByLabelText('Grupo') as HTMLSelectElement;
    await waitFor(() => {
      const values = [...groupFilter.options].map((option) => option.value).filter(Boolean).sort();
      expect(values).toEqual(expected);
    });
  });
});

describe('filtro de grupo por categoria corrente', () => {
  it('na aba Filmes, o seletor lista todos os grupos da categoria (movie)', async () => {
    const user = userEvent.setup();
    const { bridge } = setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Filmes/ }));
    await screen.findByRole('heading', { name: 'Filmes' });

    const movieGroups = await bridge.catalog.listGroups('movie');
    const expected = movieGroups.map((group) => group.name).sort();

    const groupFilter = screen.getByLabelText('Grupo') as HTMLSelectElement;
    await waitFor(() => {
      const values = [...groupFilter.options].map((option) => option.value).filter(Boolean).sort();
      expect(values).toEqual(expected);
    });
  });

  it('selecionar um grupo em Filmes filtra a lista e o contador', async () => {
    const user = userEvent.setup();
    const { bridge } = setupBridge();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Filmes/ }));
    await screen.findByRole('heading', { name: 'Filmes' });

    const movieGroups = await bridge.catalog.listGroups('movie');
    const target = movieGroups[0]!;

    const groupFilter = screen.getByLabelText('Grupo') as HTMLSelectElement;
    await waitFor(() => {
      expect(groupFilter.options.length).toBe(movieGroups.length + 1);
    });

    await user.selectOptions(groupFilter, target.name);

    await waitFor(() => {
      expect(screen.getByTestId('catalog-count')).toHaveTextContent(
        `${target.count.toLocaleString('pt-BR')} itens`,
      );
    });
    const rows = [...document.querySelectorAll('[data-testid=catalog-row]')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.textContent).toContain(target.name);
    }
  });
});