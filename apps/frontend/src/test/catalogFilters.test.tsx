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

describe('busca e filtro por grupo', () => {
  it('filtra por busca com debounce', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    const search = screen.getByLabelText('Buscar no catálogo');
    await user.type(search, 'Canal 12 HD');

    await waitFor(
      () => {
        const rows = screen.getAllByTestId('catalog-row');
        expect(rows.length).toBe(1);
        expect(rows[0]).toHaveTextContent('Canal 12 HD');
      },
      { timeout: 2000 },
    );
  });

  it('filtra por grupo (group-title)', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    const groupFilter = screen.getByLabelText('Filtrar por grupo');
    await waitFor(() => {
      expect(within(groupFilter).getAllByRole('option').length).toBeGreaterThan(1);
    });

    await user.selectOptions(groupFilter, 'Esportes');

    await waitFor(() => {
      const rows = screen.getAllByTestId('catalog-row');
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row).toHaveTextContent('Esportes');
      }
    });
  });

  it('mostra estado vazio quando nada corresponde', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    await user.type(screen.getByLabelText('Buscar no catálogo'), 'zzz-inexistente-zzz');

    await screen.findByTestId('catalog-empty');
  });
});