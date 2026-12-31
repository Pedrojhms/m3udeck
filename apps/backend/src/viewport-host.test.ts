import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

/**
 * Testes da viewport do mpv (ADR-001): janela filha sem moldura que o mpv
 * preenche via --wid. Foco do Marco 5 (E): a janela filha ignora mouse —
 * mouse/duplo-clique atravessam ela e chegam à janela principal, onde a UI
 * trata os gestos.
 */

const { MockBrowserWindow, created } = vi.hoisted(() => {
  const created: MockBrowserWindow[] = [];
  class MockBrowserWindow {
    options: Record<string, unknown>;
    destroyed = false;
    ignoreMouseCalls: boolean[] = [];
    shownInactive = 0;
    hidden = 0;
    movedTop = 0;
    bounds: { x: number; y: number; width: number; height: number } | null = null;
    resizableCalls: boolean[] = [];
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(options: Record<string, unknown>) {
      this.options = options;
      created.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }
    off(event: string, listener: (...args: unknown[]) => void): void {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((fn) => fn !== listener),
      );
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    destroy(): void {
      this.destroyed = true;
    }
    getNativeWindowHandle(): Buffer {
      // HWND fictício 0x1234 em 8 bytes (LittleEndian)
      const handle = Buffer.alloc(8);
      handle.writeBigUInt64LE(0x1234n);
      return handle;
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds };
    }
    showInactive(): void {
      this.shownInactive += 1;
    }
    hide(): void {
      this.hidden += 1;
    }
    moveTop(): void {
      this.movedTop += 1;
    }
    setResizable(resizable: boolean): void {
      this.resizableCalls.push(resizable);
    }
    getContentBounds(): { x: number; y: number; width: number; height: number } {
      return { x: 100, y: 50, width: 1280, height: 720 };
    }
    setIgnoreMouseEvents(ignore: boolean): void {
      this.ignoreMouseCalls.push(ignore);
    }
  }
  return { MockBrowserWindow, created };
});

vi.mock('electron', () => ({ BrowserWindow: MockBrowserWindow }));

import { ElectronViewportHost } from './viewport-host.js';

type MockWindow = InstanceType<typeof MockBrowserWindow>;

/** O host tipa a janela dona como BrowserWindow do electron; o mock é estrutural. */
function asParent(win: MockWindow): BrowserWindow {
  return win as unknown as BrowserWindow;
}

/** A janela filha é a única criada com a opção `parent` (o pai também é mock). */
function childWindows(): MockWindow[] {
  return created.filter((win) => win.options['parent'] !== undefined);
}

function onlyChild(): MockWindow {
  const wins = childWindows();
  expect(wins).toHaveLength(1);
  return wins[0]!;
}

beforeEach(() => {
  created.length = 0;
});

describe('ElectronViewportHost', () => {
  it('cria janela filha sem moldura, fora da taskbar, sem foco e transparente', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    const hwnd = host.ensure();
    const win = onlyChild();
    expect(hwnd).toBe(0x1234);
    expect(win.options['frame']).toBe(false);
    expect(win.options['skipTaskbar']).toBe(true);
    expect(win.options['focusable']).toBe(false);
    expect(win.options['transparent']).toBe(true);
    expect(win.options['hasShadow']).toBe(false);
    expect(win.options['show']).toBe(false);
    expect(win.options['parent']).toBe(parent);
    expect(win.options['webPreferences']).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    // nasce visível (inativa) na posição da área de conteúdo da pai
    expect(win.shownInactive).toBe(1);
    expect(win.bounds).toEqual({ x: 100, y: 50, width: 640, height: 360 });
  });

  it('B6: nasce com os cinco flags de interação false e applyBounds mantém o toggle setResizable', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    host.ensure();
    const win = onlyChild();
    // janela puramente controlada pela UI: sem borda de resize/move
    expect(win.options['resizable']).toBe(false);
    expect(win.options['movable']).toBe(false);
    expect(win.options['minimizable']).toBe(false);
    expect(win.options['maximizable']).toBe(false);
    expect(win.options['fullscreenable']).toBe(false);
    // applyBounds (setBounds da UI): bounds sincronizam sem erro e o
    // toggle setResizable(true)→setBounds→setResizable(false) sempre fecha
    // com resizable:false para o usuário
    host.setBounds({ x: 10, y: 20, width: 640, height: 360, visible: true });
    expect(win.bounds).toEqual({ x: 110, y: 70, width: 640, height: 360 });
    // ensure() inicial (bounds default sobre a área de conteúdo) + setBounds
    expect(win.resizableCalls).toEqual([true, false, true, false]);
  });

  it('ignore-mouse: a janela filha ignora mouse para que cliques cheguem à principal (Marco 5 E)', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    host.ensure();
    const win = onlyChild();
    expect(win.ignoreMouseCalls).toEqual([true]);
    // idempotência: ensure() repetido não cria nova janela nem repete a flag
    expect(host.ensure()).toBe(0x1234);
    expect(childWindows()).toHaveLength(1);
    expect(win.ignoreMouseCalls).toEqual([true]);
  });

  it('setBounds reposiciona relativo à área de conteúdo da pai; visible=false esconde', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    host.ensure();
    const win = onlyChild();
    host.setBounds({ x: 10, y: 20, width: 640, height: 360, visible: true });
    expect(win.bounds).toEqual({ x: 110, y: 70, width: 640, height: 360 });
    host.setBounds({ x: 10, y: 20, width: 640, height: 360, visible: false });
    expect(win.hidden).toBe(1);
  });

  it('move/resize da janela dona reaplica os bounds da filha', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    host.ensure();
    const win = onlyChild();
    host.setBounds({ x: 0, y: 0, width: 320, height: 180, visible: true });
    // pai muda de posição: a filha segue (janela owned não se move sozinha)
    parent.getContentBounds = () => ({ x: 300, y: 200, width: 1280, height: 720 });
    for (const event of ['move', 'resize', 'maximize', 'unmaximize', 'restore']) {
      for (const listener of parent.listeners.get(event) ?? []) listener();
    }
    expect(win.bounds).toEqual({ x: 300, y: 200, width: 320, height: 180 });
  });

  it('destroy destrói a janela e desassina os eventos da pai', () => {
    const parent = new MockBrowserWindow({});
    const host = new ElectronViewportHost(() => asParent(parent));
    host.ensure();
    const win = onlyChild();
    expect((parent.listeners.get('move') ?? []).length).toBe(1);
    host.destroy();
    expect(win.destroyed).toBe(true);
    expect(parent.listeners.get('move')).toEqual([]);
    expect(host.getWindow()).toBeNull();
  });
});