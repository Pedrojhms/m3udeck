import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { createMockBridge, type MockOptions } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { UpdateBanner } from '../components/UpdateBanner.js';

function useBridge(options?: MockOptions): void {
  window.iptvApi = createMockBridge(options);
}

beforeEach(() => {
  resetBridgeForTests();
  useBridge();
});

describe('aviso in-app de atualização (M4)', () => {
  it('exibe o banner com versão e notas quando há atualização disponível', async () => {
    useBridge({ updateAvailable: true, updateVersion: '0.2.0', updateNotes: 'Melhorias no player.' });
    render(<App />);

    const banner = await screen.findByTestId('update-banner');
    expect(banner).toHaveTextContent('Nova versão disponível: 0.2.0');
    expect(banner).toHaveTextContent('Você está na 0.1.0');
    expect(screen.getByTestId('update-release-notes')).toHaveTextContent('Melhorias no player.');
    // O banner não bloqueia o catálogo: as linhas continuam renderizando.
    expect(screen.getAllByTestId('catalog-row').length).toBeGreaterThan(0);
  });

  it('botão NSIS chama install() e a barra de progresso renderiza', async () => {
    useBridge({ updateAvailable: true });
    const bridge = window.iptvApi!;
    const installSpy = vi.spyOn(bridge.update, 'install');
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    await user.click(screen.getByTestId('update-install'));
    expect(installSpy).toHaveBeenCalledOnce();

    const progress = await screen.findByTestId('update-progress');
    expect(progress).toHaveAttribute('role', 'progressbar');
    expect(Number(progress.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(0);
    // O download simulado avança até a conclusão.
    await waitFor(
      () => {
        expect(screen.getByTestId('update-downloaded')).toBeInTheDocument();
      },
      { timeout: 2000 },
    );
  });

  it('botão Portable chama openReleasePage()', async () => {
    useBridge({ updateAvailable: true, updateMode: 'portable' });
    const bridge = window.iptvApi!;
    const openSpy = vi.spyOn(bridge.update, 'openReleasePage');
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    expect(screen.queryByTestId('update-install')).toBeNull();
    await user.click(screen.getByTestId('update-open-release'));
    expect(openSpy).toHaveBeenCalledOnce();
  });

  it('banner não aparece quando o estado é not-available', async () => {
    render(<App />);

    await screen.findAllByTestId('catalog-row');
    expect(screen.queryByTestId('update-banner')).toBeNull();
    expect(screen.queryByTestId('update-error')).toBeNull();
  });

  it('erro de checagem vira aviso discreto e dispensável', async () => {
    useBridge({ updateError: 'Falha de rede ao consultar a release.' });
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-error');
    expect(screen.queryByTestId('update-banner')).toBeNull();
    await user.click(screen.getByTestId('update-error-dismiss'));
    expect(screen.queryByTestId('update-error')).toBeNull();
  });

  it('falha de instalação exibe o motivo com retry e fallback manual dentro do banner', async () => {
    useBridge({ updateAvailable: true, updateInstallError: 'Checksum inválido no instalador.' });
    const bridge = window.iptvApi!;
    const installSpy = vi.spyOn(bridge.update, 'install');
    const openSpy = vi.spyOn(bridge.update, 'openReleasePage');
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    await user.click(screen.getByTestId('update-install'));

    // O erro aparece dentro do banner de updateAvailable (não no aviso discreto).
    const error = await screen.findByTestId('update-install-error');
    expect(error).toHaveTextContent('Checksum inválido no instalador.');
    expect(screen.getByTestId('update-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('update-error')).toBeNull();
    // O banner não bloqueia o catálogo.
    expect(screen.getAllByTestId('catalog-row').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('update-install')).toBeNull();

    // Retry re-chama install(); fallback abre a página da release.
    await user.click(screen.getByTestId('update-retry'));
    expect(installSpy).toHaveBeenCalledTimes(2);
    await user.click(screen.getByTestId('update-manual'));
    expect(openSpy).toHaveBeenCalledOnce();
  });

  it('falha de install() sem event.result prévio exibe o motivo real no banner', async () => {
    useBridge({ updateAvailable: true });
    const bridge = window.iptvApi!;
    // install() rejeita sem emitir evento com result: o motivo real da Promise
    // deve chegar ao banner em vez de sumir atrás do texto genérico (bug 1-FE).
    vi.spyOn(bridge.update, 'install').mockRejectedValue(new Error('Download truncado no meio.'));
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    await user.click(screen.getByTestId('update-install'));

    const error = await screen.findByTestId('update-install-error');
    expect(error).toHaveTextContent('Download truncado no meio.');
    expect(error).not.toHaveTextContent('Falha ao instalar a atualização.');
  });

  it('tentativa de install() seguinte limpa o motivo anterior', async () => {
    useBridge({ updateAvailable: true });
    const bridge = window.iptvApi!;
    vi.spyOn(bridge.update, 'install').mockRejectedValueOnce(new Error('Primeira falha.'));
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    const installBtn = screen.getByTestId('update-install');
    await user.click(installBtn);
    expect(await screen.findByTestId('update-install-error')).toHaveTextContent('Primeira falha.');

    // Segunda tentativa: o spy volta ao comportamento original do mock (sucesso
    // com progresso) — o motivo capturado da primeira falha não pode sobreviver.
    await user.click(screen.getByTestId('update-retry'));
    await screen.findByTestId('update-downloaded');
    expect(screen.queryByTestId('update-install-error')).not.toBeInTheDocument();
  });

  it('estado downloaded oferece o botão explícito Reiniciar e instalar', async () => {
    useBridge({ updateAvailable: true });
    const bridge = window.iptvApi!;
    const installSpy = vi.spyOn(bridge.update, 'install');
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('update-banner');
    await user.click(screen.getByTestId('update-install'));
    await screen.findByTestId('update-downloaded');

    const restart = screen.getByTestId('update-restart');
    expect(restart).toHaveTextContent('Reiniciar e instalar');
    await user.click(restart);
    expect(installSpy).toHaveBeenCalledTimes(2);
  });

  it('cancela a inscrição em onStateChanged no unmount', () => {
    const unsubscribe = vi.fn();
    const bridge = createMockBridge();
    vi.spyOn(bridge.update, 'onStateChanged').mockReturnValue(unsubscribe);

    const view = render(<UpdateBanner bridge={bridge} />);
    view.unmount();

    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});