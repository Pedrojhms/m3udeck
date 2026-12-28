import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.js';
import { createMockBridge } from '../api/mock.js';
import { resetBridgeForTests } from '../api/bridge.js';
import { triggerResizeObservers } from './setup.js';

beforeEach(() => {
  resetBridgeForTests();
});

describe('sincronização de viewport (ResizeObserver → setViewport)', () => {
  it('envia os bounds iniciais medidos da viewport dedicada', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    render(<App />);

    await waitFor(() => {
      expect(listener).toHaveBeenCalled();
    });
    // O setup de testes fixa getBoundingClientRect em 900×600 na origem.
    expect(listener).toHaveBeenCalledWith({ x: 0, y: 0, width: 900, height: 600, visible: true });
  });

  it('reenvia bounds novas quando a viewport muda de tamanho', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    render(<App />);
    await waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });

    const viewport = screen.getByTestId('player-viewport');
    viewport.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 400, height: 225 } as DOMRect);

    triggerResizeObservers();
    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith({ x: 10, y: 20, width: 400, height: 225, visible: true });
    });
  });

  it('marca visible=false quando a viewport colapsa', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    render(<App />);
    await waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });

    const viewport = screen.getByTestId('player-viewport');
    viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);

    triggerResizeObservers();
    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 0, height: 0, visible: false });
    });
  });

  it('não repete bounds idênticas (dedupe do hook)', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    render(<App />);
    await waitFor(() => {
      expect(listener).toHaveBeenCalledTimes(1);
    });

    // Resize sem mudança de medidas: nenhuma chamada nova.
    triggerResizeObservers();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});