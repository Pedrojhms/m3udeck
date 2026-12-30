import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';

beforeEach(() => {
  resetBridgeForTests();
  window.iptvApi = createMockBridge({ engineAvailable: false });
});

describe('painel do player', () => {
  it('avisa missing_binary e destrava após escolher o binário via pickBinaryPath → setBinaryPath', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('missing-binary-warning');
    expect(screen.getByTestId('player-status')).toHaveTextContent('Motor não configurado');
    expect(screen.getByTestId('stop-btn')).toBeDisabled();

    await user.click(screen.getByTestId('pick-binary-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
  });

  it('controles play/pause/resume/stop, volume e mute ligados ao contrato', async () => {
    const user = userEvent.setup();
    render(<App />);

    // Destrava o motor antes de reproduzir.
    await screen.findByTestId('missing-binary-warning');
    await user.click(screen.getByTestId('pick-binary-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });

    const [row] = await screen.findAllByTestId('catalog-row');
    await user.click(row!);

    await user.click(screen.getByTestId('play-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
    expect(screen.getByTestId('stop-btn')).toBeEnabled();

    await user.click(screen.getByTestId('play-btn')); // unificado: pausa
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Pausado');
    });

    await user.click(screen.getByTestId('play-btn')); // unificado: retoma
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });

    const volume = screen.getByTestId('volume-slider');
    fireEvent.change(volume, { target: { value: '40' } });
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('40');
    });

    const mute = screen.getByTestId('mute-toggle');
    await user.click(mute);
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).toHaveAttribute('aria-pressed', 'true');
    });

    await user.click(screen.getByTestId('stop-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
    });
    expect(screen.getByTestId('stop-btn')).toBeDisabled();
  });

  it('fluxo guiado de missing_binary: diagnóstico, re-diagnóstico e caminho manual destravam o motor', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('missing-binary-warning');
    // O painel mostra o estado do diagnóstico (sem caminho configurado); o
    // motivo já está no texto do aviso — sem repetição tripla.
    const diag = screen.getByTestId('diagnostics-info');
    expect(diag).toHaveTextContent('Nenhum caminho configurado.');

    // Re-diagnóstico sem mudança: o aviso continua.
    await user.click(screen.getByTestId('re-diagnose-btn'));
    expect(screen.getByTestId('missing-binary-warning')).toBeInTheDocument();

    // Caminho manual: botão desabilitado vazio, habilita ao digitar.
    const input = screen.getByTestId('binary-path-input');
    expect(screen.getByTestId('use-path-btn')).toBeDisabled();
    await user.type(input, 'C:\\Tools\\mpv\\mpv.exe');
    await user.click(screen.getByTestId('use-path-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('player-status')).toHaveTextContent('Pronto');
  });

  it('restore automático: setBinaryPath(null) limpa o override e reexecuta a descoberta', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('missing-binary-warning');
    const input = screen.getByTestId('binary-path-input');
    await user.type(input, 'C:\\Tools\\mpv\\mpv.exe');
    await user.click(screen.getByTestId('use-path-btn'));

    // Motor destravado com caminho configurado pelo usuário (origem 'configured').
    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });
    const source = screen.getByTestId('engine-source');
    expect(source).toHaveTextContent('C:\\Tools\\mpv\\mpv.exe');
    expect(source).toHaveTextContent('configurado pelo usuário');

    // Restore: volta para a descoberta automática (aqui, binário ausente).
    await user.click(screen.getByTestId('restore-auto-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('missing-binary-warning')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('engine-source')).not.toBeInTheDocument();
    expect(screen.getByTestId('diagnostics-info')).toHaveTextContent('Nenhum caminho configurado.');
  });

  it('caminho manual inválido (sem .exe ou iniciando com -) é rejeitado com aviso', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('missing-binary-warning');
    const input = screen.getByTestId('binary-path-input');
    await user.type(input, 'C:\\Tools\\mpv\\mpv');
    await user.click(screen.getByTestId('use-path-btn'));
    expect(screen.getByText(/Caminho inválido/)).toBeInTheDocument();
    expect(screen.getByTestId('missing-binary-warning')).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, '-force-window');
    await user.click(screen.getByTestId('use-path-btn'));
    expect(screen.getByText(/Caminho inválido/)).toBeInTheDocument();
    expect(screen.getByTestId('missing-binary-warning')).toBeInTheDocument();
  });

  it('status invalid_binary ramifica o aviso: caminho em destaque + restaurar detecção', async () => {
    const user = userEvent.setup();
    window.iptvApi = createMockBridge({
      engineAvailable: false,
      invalidBinary: true,
      pickBinaryPathValue: 'C:\\Tools\\fake\\not-mpv.exe',
    });
    render(<App />);

    // Sem caminho configurado ainda: aviso de binário ausente.
    await screen.findByTestId('missing-binary-warning');
    expect(screen.getByTestId('missing-binary-warning')).toHaveTextContent('Motor');

    // O usuário aponta um .exe que não é mpv: o aviso ramifica por status.
    await user.click(screen.getByTestId('pick-binary-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('missing-binary-warning')).toHaveTextContent(
        'Binário configurado inválido',
      );
    });
    expect(screen.getByTestId('missing-binary-warning')).toHaveTextContent(
      'C:\\Tools\\fake\\not-mpv.exe',
    );
    expect(screen.getByTestId('restore-auto-warning-btn')).toBeInTheDocument();
    // O motivo estruturado do diagnóstico aparece só neste caso.
    expect(screen.getByTestId('invalid-binary-message')).toHaveTextContent(
      'O binário informado não é um executável mpv válido.',
    );

    // Restaurar a detecção automática volta ao aviso de binário ausente.
    await user.click(screen.getByTestId('restore-auto-warning-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('missing-binary-warning')).toHaveTextContent('Motor');
    });
    expect(screen.queryByTestId('restore-auto-warning-btn')).not.toBeInTheDocument();
  });
});
