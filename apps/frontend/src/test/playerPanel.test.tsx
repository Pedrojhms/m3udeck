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
    expect(screen.getByTestId('player-status')).toHaveTextContent('missing_binary');
    expect(screen.getByTestId('stop-btn')).toBeDisabled();

    await user.click(screen.getByTestId('pick-binary-btn'));

    await waitFor(() => {
      expect(screen.queryByTestId('missing-binary-warning')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('player-status')).toHaveTextContent('idle');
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
      expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    });
    expect(screen.getByTestId('stop-btn')).toBeEnabled();

    await user.click(screen.getByTestId('pause-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('paused');
    });

    await user.click(screen.getByTestId('pause-btn')); // Retomar
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('playing');
    });

    const volume = screen.getByTestId('volume-slider');
    fireEvent.change(volume, { target: { value: '40' } });
    await waitFor(() => {
      expect(screen.getByTestId('volume-slider')).toHaveValue('40');
    });

    const mute = screen.getByTestId('mute-toggle');
    await user.click(mute);
    await waitFor(() => {
      expect(screen.getByTestId('mute-toggle')).toBeChecked();
    });

    await user.click(screen.getByTestId('stop-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('idle');
    });
    expect(screen.getByTestId('stop-btn')).toBeDisabled();
  });
});