import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

async function enableGateway(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId('gateway-toggle'));
  await waitFor(() => {
    expect(screen.getByTestId('gateway-toggle')).toBeChecked();
  });
}

async function currentToken(): Promise<string> {
  return window.iptvApi!.gateway.getStatus().then((status) => status.token);
}

describe('gateway — Configurações de rede local', () => {
  it('toggle desligado por padrão; ao ligar mostra status, token mascarado, QR e URL', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    // Off por padrão, sem painel expandido.
    expect(screen.getByTestId('gateway-toggle')).not.toBeChecked();
    expect(screen.getByTestId('gateway-status')).toHaveTextContent('Desligado');
    expect(screen.queryByTestId('gateway-qr')).toBeNull();
    expect(screen.queryByTestId('gateway-token')).toBeNull();

    await enableGateway(user);

    // Status ligado + token mascarado (prefixo visível, cauda com bullets).
    await screen.findByTestId('gateway-token');
    expect(screen.getByTestId('gateway-status')).toHaveTextContent(/Ligado — escutando na porta 8787/);
    const masked = screen.getByTestId('gateway-token').textContent ?? '';
    expect(masked).toMatch(/^[0-9a-f]{8}•{24}$/);

    // O token completo NUNCA aparece no DOM (só mascarado).
    const token = await currentToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(screen.getByTestId('gateway-settings')).not.toHaveTextContent(token);

    // QR + URL LAN de pareamento.
    const qr = await screen.findByTestId('gateway-qr');
    expect(qr.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(qr).toHaveAttribute('alt', 'QR Code de pareamento: http://192.168.0.25:8787');
    expect(screen.getByTestId('gateway-url')).toHaveTextContent('http://192.168.0.25:8787');
  });

  it('desligar o toggle esconde token/QR e volta ao estado desligado', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);
    await enableGateway(user);
    await screen.findByTestId('gateway-qr');

    await user.click(screen.getByTestId('gateway-toggle'));
    await waitFor(() => {
      expect(screen.getByTestId('gateway-toggle')).not.toBeChecked();
    });
    expect(screen.getByTestId('gateway-status')).toHaveTextContent('Desligado');
    expect(screen.queryByTestId('gateway-qr')).toBeNull();
    expect(screen.queryByTestId('gateway-token')).toBeNull();
  });

  it('porta: rejeita valor inválido sem chamar setPort e aplica valor válido', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);
    await enableGateway(user);
    await screen.findByTestId('gateway-port');

    const portInput = screen.getByTestId('gateway-port');
    expect(portInput).toHaveValue('8787');

    // Inválida (fora do intervalo): erro em role=alert e porta inalterada.
    await user.clear(portInput);
    await user.type(portInput, '0');
    await user.click(screen.getByRole('button', { name: 'Aplicar porta' }));
    await screen.findByTestId('gateway-port-error');
    expect(screen.getByTestId('gateway-port-error')).toHaveTextContent('Porta inválida');
    expect(portInput).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('gateway-status')).toHaveTextContent('porta 8787');

    // Não numérica também é rejeitada.
    await user.clear(portInput);
    await user.type(portInput, 'abc');
    await user.click(screen.getByRole('button', { name: 'Aplicar porta' }));
    await screen.findByTestId('gateway-port-error');

    // Válida: aplica, atualiza status e a URL de pareamento.
    await user.clear(portInput);
    await user.type(portInput, '9000');
    await user.click(screen.getByRole('button', { name: 'Aplicar porta' }));
    await waitFor(() => {
      expect(screen.getByTestId('gateway-status')).toHaveTextContent('porta 9000');
    });
    expect(screen.getByTestId('gateway-url')).toHaveTextContent('http://192.168.0.25:9000');
    expect(screen.queryByTestId('gateway-port-error')).toBeNull();
    expect(screen.getByTestId('gateway-message')).toHaveTextContent('Porta atualizada para 9000.');
  });

  it('copiar token usa o clipboard e rotacionar gera um token novo', async () => {
    const user = userEvent.setup();
    // O stub do clipboard precisa ser definido DEPOIS do userEvent.setup().
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<App />);
    await openPlaylists(user);
    await enableGateway(user);
    await screen.findByTestId('gateway-token');

    const before = await currentToken();
    await user.click(screen.getByTestId('gateway-copy-btn'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(before);
    });
    expect(screen.getByTestId('gateway-message')).toHaveTextContent('Token copiado.');

    // Rotação: novo token 64-hex diferente do anterior; display atualizado.
    await user.click(screen.getByTestId('gateway-rotate-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('gateway-message')).toHaveTextContent('Novo token gerado.');
    });
    const after = await currentToken();
    expect(after).toMatch(/^[0-9a-f]{64}$/);
    expect(after).not.toBe(before);
    expect(screen.getByTestId('gateway-token').textContent).toBe(`${after.slice(0, 8)}${'•'.repeat(24)}`);
  });

  it('erro de bind: alerta em role=alert, status de falha e sem QR/URL', async () => {
    resetBridgeForTests();
    window.iptvApi = createMockBridge({ gateway: { error: 'EADDRINUSE: porta 8787 já em uso' } });
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);
    await enableGateway(user);

    const alert = await screen.findByTestId('gateway-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('EADDRINUSE: porta 8787 já em uso');
    // Estado real do GatewayHost em bind falho: enabled=true, running=false,
    // error!=null — a UI mostra falha e não oferece QR/URL de quem não escuta.
    expect(screen.getByTestId('gateway-status')).toHaveTextContent('Ligado — falha ao iniciar');
    expect(screen.queryByTestId('gateway-qr')).toBeNull();
    expect(screen.queryByTestId('gateway-url')).toBeNull();
  });

  it('IP não resolvido: sem QR, mensagem de espera no lugar', async () => {
    resetBridgeForTests();
    window.iptvApi = createMockBridge({ gateway: { ip: null } });
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);
    await enableGateway(user);

    await screen.findByTestId('gateway-url-pending');
    expect(screen.getByTestId('gateway-url-pending')).toHaveTextContent('IP local não resolvido');
    expect(screen.queryByTestId('gateway-qr')).toBeNull();
    // Token continua disponível mesmo sem QR.
    expect(screen.getByTestId('gateway-token')).toBeInTheDocument();
  });

  it('estado inicial ligado (restaurado no boot) já abre expandido', async () => {
    resetBridgeForTests();
    window.iptvApi = createMockBridge({ gateway: { enabled: true, token: 'a'.repeat(64) } });
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    expect(screen.getByTestId('gateway-toggle')).toBeChecked();
    await screen.findByTestId('gateway-qr');
    expect(screen.getByTestId('gateway-token').textContent).toBe(`${'a'.repeat(8)}${'•'.repeat(24)}`);
  });

  it('section acessível: rótulo e controle por label', async () => {
    const user = userEvent.setup();
    render(<App />);
    await openPlaylists(user);

    const section = screen.getByTestId('gateway-settings');
    expect(section).toHaveAttribute('aria-label', 'Compartilhar biblioteca na rede local');
    expect(within(section).getByRole('checkbox', { name: /Compartilhar biblioteca na rede local/ })).toBe(screen.getByTestId('gateway-toggle'));
    expect(within(section).getByRole('heading', { name: 'Rede local' })).toBeInTheDocument();
  });
});
