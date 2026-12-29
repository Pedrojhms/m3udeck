import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';

beforeEach(() => {
  resetBridgeForTests();
});

async function unlockAndPlay(overrides?: Parameters<typeof createMockBridge>[0]): Promise<void> {
  window.iptvApi = createMockBridge({ engineAvailable: true, ...overrides });
  const user = userEvent.setup();
  render(<App />);
  const [row] = await screen.findAllByTestId('catalog-row');
  await user.click(row!);
  await user.click(screen.getByTestId('play-btn'));
  await waitFor(() => {
    expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
  });
}

describe('controles do player (M2)', () => {
  it('seek em VOD move a posição e o tempo exibido', async () => {
    await unlockAndPlay();

    const seek = screen.getByTestId('seek-slider');
    expect(seek).toHaveAttribute('max', '3600');
    fireEvent.change(seek, { target: { value: '120' } });
    // O commit acontece no release do arraste (pointerup), não durante o arraste.
    fireEvent.pointerUp(seek);

    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue('120');
    });
    expect(screen.getByText('2:00 / 1:00:00')).toBeInTheDocument();
  });

  it('canal ao vivo (sem duração) esconde o seek e mostra o selo Ao vivo', async () => {
    await unlockAndPlay({ durationSec: null });

    expect(screen.queryByTestId('seek-slider')).not.toBeInTheDocument();
    expect(screen.getByTestId('player-live')).toHaveTextContent('Ao vivo');
  });

  it('botão de tela cheia alterna aria-pressed e o rótulo', async () => {
    await unlockAndPlay();
    const user = userEvent.setup();

    const button = screen.getByTestId('fullscreen-btn');
    expect(button).toHaveAttribute('aria-pressed', 'false');

    await user.click(button);
    await waitFor(() => {
      expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'true');
    });
    expect(screen.getByTestId('fullscreen-btn')).toHaveTextContent('Sair');

    await user.click(screen.getByTestId('fullscreen-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('fullscreen-btn')).toHaveAttribute('aria-pressed', 'false');
    });
  });

  it('seleção de faixas de áudio e legenda segue o contrato selectTrack', async () => {
    await unlockAndPlay();

    // O mock expõe 1 faixa de áudio (selecionada) e 1 de legenda (não selecionada).
    const audio = screen.getByTestId('audio-track-select');
    expect(audio).toHaveValue('1');
    const sub = screen.getByTestId('sub-track-select');
    expect(sub).toHaveValue('');

    fireEvent.change(sub, { target: { value: '2' } });
    await waitFor(() => {
      expect(screen.getByTestId('sub-track-select')).toHaveValue('2');
    });

    // Desligar a legenda volta para a opção nula.
    fireEvent.change(screen.getByTestId('sub-track-select'), { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getByTestId('sub-track-select')).toHaveValue('');
    });
  });

  it('botões ±10s usam seek relativo sobre a posição atual', async () => {
    await unlockAndPlay();
    const user = userEvent.setup();

    // A posição inicial pode ser retoma de última sessão (lastPositionSec);
    // os botões são relativos, então comparamos com o valor atual do slider.
    const initial = Number((screen.getByTestId('seek-slider') as HTMLInputElement).value);

    await user.click(screen.getByTestId('seek-forward-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue(String(initial + 10));
    });

    await user.click(screen.getByTestId('seek-back-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('seek-slider')).toHaveValue(String(initial));
    });
  });

  it('erro de reprodução mostra a mensagem e o retry reproduz de novo', async () => {
    window.iptvApi = createMockBridge({ engineAvailable: true, failPlayWith: 'Stream indisponível' });
    const user = userEvent.setup();
    render(<App />);

    const [row] = await screen.findAllByTestId('catalog-row');
    await user.click(row!);
    await user.click(screen.getByTestId('play-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Erro');
    });
    expect(screen.getByTestId('player-error-message')).toHaveTextContent('Stream indisponível');
    expect(screen.getByTestId('retry-btn')).toBeEnabled();

    await user.click(screen.getByTestId('retry-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });
    expect(screen.queryByTestId('player-error-block')).not.toBeInTheDocument();
  });
});
