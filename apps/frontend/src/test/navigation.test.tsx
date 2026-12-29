import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import type { CatalogPage } from '@m3udeck/contracts';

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

describe('busca: loading amigável, debounce ~320ms e descarte de respostas', () => {
  it('spinner "Buscando…" em região viva e lista anterior atenuada (não desmontada)', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('catalog-row');
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'Canal 12 HD');

    // Durante o debounce/refetch: rótulo "Buscando…" com aria-live polite,
    // spinner presente, lista anterior montada (atenuada + inert, sem
    // flicker) e — o ponto do fix — loading já derivado no render: entre o
    // debounce disparar e a resposta chegar não existe quadro com
    // search-status vazio (antiga janela entre effect e pintura).
    const status = screen.getByTestId('search-status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('Buscando…');
    expect(status.querySelector('.catalog-spinner')).not.toBeNull();
    const wrap = screen.getByTestId('catalog-list-wrap');
    expect(wrap).toHaveClass('catalog-list-loading');
    expect(wrap.hasAttribute('inert')).toBe(true);
    expect(screen.getAllByTestId('catalog-row').length).toBeGreaterThan(0);

    // Resposta pronta: spinner some, atenuação/inert saem e a lista é filtrada.
    await waitFor(() => {
      expect(screen.getByTestId('search-status')).toBeEmptyDOMElement();
    }, { timeout: 2000 });
    expect(screen.getByTestId('catalog-list-wrap')).not.toHaveClass('catalog-list-loading');
    expect(screen.getByTestId('catalog-list-wrap').hasAttribute('inert')).toBe(false);
    const rows = screen.getAllByTestId('catalog-row');
    expect(rows.length).toBe(1);
    expect(rows[0]).toHaveTextContent('Canal 12 HD');
  });

  it('botão limpar esvazia o campo, devolve o foco e some', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('catalog-row');
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'canal');

    const clear = screen.getByTestId('search-clear');
    await user.click(clear);
    expect(search).toHaveValue('');
    expect(document.activeElement).toBe(search);
    expect(screen.queryByTestId('search-clear')).not.toBeInTheDocument();
    // Lista volta ao estado cheio (busca limpa).
    await waitFor(() => {
      expect(screen.getAllByTestId('catalog-row').length).toBeGreaterThan(1);
    }, { timeout: 2000 });
  });

  it('Esc no campo limpa a busca', async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('catalog-row');
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'canal');
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(screen.queryByTestId('search-clear')).not.toBeInTheDocument();
  });

  it('refetch por troca de grupo mostra "Atualizando…" (rótulo só de busca é "Buscando…")', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const originalQuery = bridge.catalog.query.bind(bridge.catalog);
    const pending: { resolve: (page: CatalogPage) => void }[] = [];
    bridge.catalog.query = () =>
      new Promise((resolve) => {
        pending.push({ resolve: resolve as (page: CatalogPage) => void });
      });
    window.iptvApi = bridge;
    const user = userEvent.setup();
    render(<App />);

    // Query inicial pendente até resolver manualmente.
    await waitFor(() => expect(pending.length).toBe(1), { timeout: 2000 });
    pending[0]!.resolve(await originalQuery({ category: 'live', offset: 0, limit: 500 }));
    await screen.findAllByTestId('catalog-row');

    // Grupos carregam em paralelo: espera a primeira opção real existir.
    const group = screen.getByLabelText('Grupo');
    await waitFor(() => {
      expect(within(group).getAllByRole('option').length).toBeGreaterThan(1);
    }, { timeout: 2000 });
    const groupOption = within(group).getAllByRole('option')[1] as HTMLOptionElement;
    await user.selectOptions(group, groupOption.value);

    // Refetch em voo sobre lista não vazia, sem busca envolvida: rótulo
    // "Atualizando…" (preciso) e lista atenuada/inerte.
    expect(screen.getByTestId('search-status')).toHaveTextContent('Atualizando…');
    expect(screen.getByTestId('search-status')).not.toHaveTextContent('Buscando…');
    expect(screen.getByTestId('catalog-list-wrap')).toHaveClass('catalog-list-loading');

    pending[1]!.resolve(
      await originalQuery({ category: 'live', groupTitle: groupOption.value, offset: 0, limit: 500 }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('search-status')).toBeEmptyDOMElement();
    }, { timeout: 2000 });
  });

  it('debounce agrupa as teclas em uma query e seqRef descarta resposta antiga', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const originalQuery = bridge.catalog.query.bind(bridge.catalog);
    const pending: { search: string; resolve: (page: CatalogPage) => void }[] = [];
    bridge.catalog.query = (query) =>
      new Promise((resolve) => {
        pending.push({ search: query.search ?? '', resolve: resolve as (page: CatalogPage) => void });
      });
    window.iptvApi = bridge;
    const user = userEvent.setup();
    render(<App />);

    // Query inicial do mount fica pendente até ser resolvida manualmente.
    await waitFor(() => expect(pending.length).toBe(1), { timeout: 2000 });
    pending[0]!.resolve(await originalQuery({ category: 'live', offset: 0, limit: 500 }));
    await screen.findAllByTestId('catalog-row');

    // Digitação rápida: o debounce (~320ms) dispara UMA query com o texto
    // completo — não uma por tecla.
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'Canal 12');
    await waitFor(() => expect(pending.length).toBe(2), { timeout: 2000 });
    expect(pending[1]!.search).toBe('Canal 12');

    // Segunda busca antes da primeira responder: duas queries em voo.
    await user.type(search, ' HD');
    await waitFor(() => expect(pending.length).toBe(3), { timeout: 2000 });
    expect(pending[2]!.search).toBe('Canal 12 HD');

    // Resolve a mais NOVA primeiro; a antiga (seq obsoleta) é descartada.
    pending[2]!.resolve(
      await originalQuery({ category: 'live', search: 'Canal 12 HD', offset: 0, limit: 500 }),
    );
    await waitFor(() => {
      expect(screen.getAllByTestId('catalog-row')[0]).toHaveTextContent('Canal 12 HD');
    }, { timeout: 2000 });
    const rowsAfterNew = screen.getAllByTestId('catalog-row').map((row) => row.textContent);

    // act garante que a resposta antiga foi PROCESSADA (e descartada pela
    // guarda seqRef) antes da asserção: sem a guarda, o .then sobrescreveria
    // a lista com os itens de 'Canal 12' e a comparação abaixo falharia.
    await act(async () => {
      pending[1]!.resolve(
        await originalQuery({ category: 'live', search: 'Canal 12', offset: 0, limit: 500 }),
      );
      // Flush dos microtasks: o .then da resposta antiga roda dentro do act.
      await Promise.resolve();
      await Promise.resolve();
    });
    // A resposta antiga não pode sobrescrever a nova.
    expect(screen.getByTestId('search-status')).toBeEmptyDOMElement();
    expect(screen.getAllByTestId('catalog-row').map((row) => row.textContent)).toEqual(rowsAfterNew);
  });
});