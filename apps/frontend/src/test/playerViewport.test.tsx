import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
    // Sem mídia tocando (idle), a viewport vazia envia visible: false para o
    // motor não cobrir o placeholder da caixa do player.
    expect(listener).toHaveBeenCalledWith({ x: 0, y: 0, width: 900, height: 600, visible: false });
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
      // Still idle: viewport vazia mantém visible: false mesmo com retângulo novo.
      expect(listener).toHaveBeenLastCalledWith({ x: 10, y: 20, width: 400, height: 225, visible: false });
    });
  });

  it('envia visible=true quando há mídia tocando', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: true, viewportListener: listener });
    const user = userEvent.setup();
    render(<App />);

    const [row] = await screen.findAllByTestId('catalog-row');
    await user.click(row!);
    await user.click(screen.getByTestId('play-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('player-status')).toHaveTextContent('Reproduzindo');
    });

    // Mídia ativa: a janela nativa do mpv volta a ficar visível sobre a caixa.
    await waitFor(() => {
      expect(listener).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 900, height: 600, visible: true });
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

  it('reenvia as mesmas bounds quando o setViewport rejeita (confirmação só no then)', async () => {
    const bridge = createMockBridge({ engineAvailable: true });
    const setViewport = vi
      .spyOn(bridge.player, 'setViewport')
      .mockRejectedValueOnce(new Error('motor travado'));
    window.iptvApi = bridge;
    render(<App />);

    // Primeira medição rejeitada: as bounds não são marcadas como enviadas.
    await waitFor(() => {
      expect(setViewport).toHaveBeenCalledTimes(1);
    });

    // O próximo resize reenvia as MESMAS bounds; confirmado, o dedupe volta.
    triggerResizeObservers();
    await waitFor(() => {
      expect(setViewport).toHaveBeenCalledTimes(2);
    });
    expect(setViewport.mock.calls[1]![0]).toEqual(setViewport.mock.calls[0]![0]);

    triggerResizeObservers();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(setViewport).toHaveBeenCalledTimes(2);
  });

  it('reenvia as bounds após resolver missing_binary (sync forçado por mudança de status)', async () => {
    const listener = vi.fn();
    window.iptvApi = createMockBridge({ engineAvailable: false, viewportListener: listener });
    render(<App />);

    // Binário ausente: o fluxo guiado aparece; as bounds iniciais já foram
    // aceitas pelo motor (setViewport é sempre aceito no contrato M2) e a
    // mudança de status força um reenvio mesmo com o retângulo inalterado.
    await screen.findByTestId('missing-binary-warning');
    await waitFor(() => {
      expect(listener).toHaveBeenCalled();
    });
    const callsBeforeClick = listener.mock.calls.length;

    // Fluxo guiado: escolher o mpv.exe destrava o motor.
    fireEvent.click(screen.getByTestId('pick-binary-btn'));

    // Sem o sync forçado, o dedupe bloquearia qualquer reenvio até um resize
    // da janela (o retângulo não muda quando o motor destrava).
    await waitFor(() => {
      expect(listener.mock.calls.length).toBeGreaterThan(callsBeforeClick);
    });
    // Motor destravado mas nada tocando (idle): viewport vazia → visible: false.
    expect(listener).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 900, height: 600, visible: false });

    // Depois do reenvio, o dedupe volta a valer: resize sem mudança não repete.
    triggerResizeObservers();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listener).toHaveBeenCalledTimes(callsBeforeClick + 1);
  });
});
