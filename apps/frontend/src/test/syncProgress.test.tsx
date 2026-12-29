import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';

beforeEach(() => {
  resetBridgeForTests();
  // Atraso entre fases deixa os estados intermediários do progresso determinísticos.
  window.iptvApi = createMockBridge({ syncProgressDelayMs: 25 });
});

async function openPlaylists(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /Gerenciar Playlists/ }));
  await screen.findByTestId('add-form');
}

describe('progresso de sync em escala', () => {
  it('mostra barra de download com percentual e itens parseados ao vivo, e some ao concluir', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    const firstCard = screen.getAllByTestId('source-card')[0]!;
    await user.click(within(firstCard).getByTestId('sync-btn'));

    // Fase de download: percentual cresce com os bytes recebidos.
    await waitFor(() => {
      expect(screen.getByTestId('sync-progress')).toBeInTheDocument();
      expect(screen.getByTestId('sync-progress-label')).toHaveTextContent(/Baixando \d+% —/);
    });
    const bar = screen.getByRole('progressbar', { name: /Download da playlist/ });
    const valueNow = Number(bar.getAttribute('aria-valuenow'));
    expect(valueNow).toBeGreaterThanOrEqual(0);
    expect(valueNow).toBeLessThanOrEqual(100);

    // Fase de parse: itens parseados ao vivo.
    await waitFor(() => {
      expect(screen.getByTestId('sync-progress-label')).toHaveTextContent(/Processando .* itens parseados/);
    });

    // Concluído: barra removida e mensagem de sucesso.
    await waitFor(() => {
      expect(screen.queryByTestId('sync-progress')).not.toBeInTheDocument();
      expect(screen.getByTestId('manager-message')).toHaveTextContent(/Sincronização concluída: \d+ itens/);
    });
  });

  it('falha de download grande chega via lastError da fonte com re-sync habilitado', async () => {
    resetBridgeForTests();
    window.iptvApi = createMockBridge({
      failSyncWith: 'Timeout ao baixar bloco: 30s sem chunks.',
      syncProgressDelayMs: 5,
    });
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    await user.click(within(screen.getAllByTestId('source-card')[0]!).getByTestId('sync-btn'));

    // Mensagem de erro na tela de gestão.
    await waitFor(() => {
      expect(screen.getByTestId('manager-message')).toHaveTextContent('Timeout ao baixar bloco');
    });
    // O lastError chega via fonte (lista recarregada) e aparece no card.
    await waitFor(() => {
      expect(within(screen.getAllByTestId('source-card')[0]!).getByTestId('source-error')).toHaveTextContent(
        'Timeout ao baixar bloco',
      );
    });
    // Botão de re-sync permanece habilitado após a falha.
    const syncButton = within(screen.getAllByTestId('source-card')[0]!).getByTestId('sync-btn');
    expect(syncButton).toBeEnabled();

    // Re-sync seguinte funciona (a falha do mock é consumida na primeira tentativa).
    await user.click(syncButton);
    await waitFor(() => {
      expect(screen.getByTestId('manager-message')).toHaveTextContent(/Sincronização concluída/);
    });
    await waitFor(() => {
      expect(within(screen.getAllByTestId('source-card')[0]!).queryByTestId('source-error')).toBeNull();
    });
  });

  it('degrada graciosamente quando o bridge não expõe onSyncProgress', async () => {
    // Bridge sem o método de progresso (preload antigo): sync funciona sem barra.
    resetBridgeForTests();
    const bridge = createMockBridge();
    delete (bridge.playlists as { onSyncProgress?: unknown }).onSyncProgress;
    window.iptvApi = bridge;
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    await user.click(within(screen.getAllByTestId('source-card')[0]!).getByTestId('sync-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('manager-message')).toHaveTextContent(/Sincronização concluída/);
    });
    expect(screen.queryByTestId('sync-progress')).not.toBeInTheDocument();
  });
});