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

async function openPlaylists(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /Gerenciar Playlists/ }));
  await screen.findByTestId('add-form');
}

describe('gestão de playlists', () => {
  it('lista fontes demo com status', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    const cards = screen.getAllByTestId('source-card');
    expect(cards.length).toBe(2);
    expect(within(cards[0]!).getByTestId('source-name')).toHaveValue('Demo Remota (URL)');
    expect(cards[0]).toHaveTextContent('https://playlists.demo.local/iptv-demo.m3u8');
    expect(cards[0]).toHaveTextContent(/itens/);
  });

  it('adiciona playlist por URL, sincroniza e remove', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    await user.type(screen.getByTestId('add-name'), 'Minha Lista');
    await user.type(screen.getByTestId('add-location'), 'https://exemplo.com/lista.m3u8');
    await user.selectOptions(screen.getByTestId('add-hint'), 'live');
    await user.click(screen.getByTestId('add-submit'));

    await screen.findByTestId('manager-message');
    expect(screen.getByTestId('manager-message')).toHaveTextContent('adicionada');
    await waitFor(() => {
      expect(screen.getAllByTestId('source-card').length).toBe(3);
    });

    const newCard = screen
      .getAllByTestId('source-card')
      .find((card) => (within(card).getByTestId('source-name') as HTMLInputElement).value === 'Minha Lista')!;
    expect(newCard).toBeDefined();

    await user.click(within(newCard).getByTestId('sync-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('manager-message')).toHaveTextContent(/Sincronização concluída: \d+ itens/);
    });

    await user.click(within(newCard).getByTestId('remove-btn'));
    expect(within(newCard).getByTestId('remove-btn')).toHaveTextContent('Confirmar remoção?');
    await user.click(within(newCard).getByTestId('remove-btn'));
    await waitFor(() => {
      expect(screen.getAllByTestId('source-card').length).toBe(2);
    });
  });

  it('adiciona playlist por arquivo local via pickLocalFile', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    await user.type(screen.getByTestId('add-name'), 'Lista Local');
    await user.click(screen.getByTestId('pick-file-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('add-location')).toHaveValue('C:\\Users\\demo\\Downloads\\nova-playlist.m3u8');
    });
    expect(screen.getByTestId('add-kind')).toHaveValue('file');

    await user.click(screen.getByTestId('add-submit'));
    await waitFor(() => {
      expect(screen.getAllByTestId('source-card').length).toBe(3);
    });
  });

  it('ativa/desativa e alterna auto-refresh via updateSource', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    const firstCard = screen.getAllByTestId('source-card')[0]!;
    const enabledBox = within(firstCard).getByTestId('source-enabled');
    expect(enabledBox).toBeChecked();
    await user.click(enabledBox);
    await waitFor(() => {
      expect(within(screen.getAllByTestId('source-card')[0]!).getByTestId('source-enabled')).not.toBeChecked();
    });

    const autoBox = within(screen.getAllByTestId('source-card')[0]!).getByTestId('source-autorefresh');
    expect(autoBox).toBeChecked();
    await user.click(autoBox);
    await waitFor(() => {
      expect(within(screen.getAllByTestId('source-card')[0]!).getByTestId('source-autorefresh')).not.toBeChecked();
    });
  });
});