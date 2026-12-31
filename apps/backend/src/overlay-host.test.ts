import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { PlayerStatus } from '@m3udeck/contracts';

/**
 * Testes da Overlay HUD (PLAYER-OVERLAY-BE): janela filha da viewport que
 * espelha bounds/visibilidade, vive de forma lazy (só com mídia ativa) e
 * carrega a rota `?view=overlay` do mesmo bundle com o mesmo preload.
 */

const { MockBrowserWindow, created } = vi.hoisted(() => {
  const created: MockBrowserWindow[] = [];
  class MockBrowserWindow {
    options: Record<string, unknown>;
    destroyed = false;
    visible = true;
    shownInactive = 0;
    hidden = 0;
    movedTop = 0;
    bounds: { x: number; y: number; width: number; height: number } | null = null;
    resizableCalls: boolean[] = [];
    listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.bounds = {
        x: Number(options['x'] ?? 0),
        y: Number(options['y'] ?? 0),
        width: Number(options['width'] ?? 0),
        height: Number(options['height'] ?? 0),
      };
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
      // owned windows morrem junto com a dona (Windows)
      for (const win of created) {
        if (win !== this && win.options['parent'] === this && !win.destroyed) win.destroy();
      }
      for (const listener of this.listeners.get('closed') ?? []) listener();
      this.listeners.clear();
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      return this.bounds!;
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds };
    }
    isVisible(): boolean {
      return this.visible;
    }
    showInactive(): void {
      this.visible = true;
      this.shownInactive += 1;
    }
    hide(): void {
      this.visible = false;
      this.hidden += 1;
    }
    moveTop(): void {
      this.movedTop += 1;
    }
    setResizable(resizable: boolean): void {
      this.resizableCalls.push(resizable);
    }
  }
  return { MockBrowserWindow, created };
});

vi.mock('electron', () => ({ BrowserWindow: MockBrowserWindow }));

import { ElectronOverlayHost, isMediaActiveStatus } from './overlay-host.js';

type MockWindow = InstanceType<typeof MockBrowserWindow>;

/** O host tipa a janela pai como BrowserWindow do electron; o mock é estrutural. */
function asWin(win: MockWindow): BrowserWindow {
  return win as unknown as BrowserWindow;
}

function onlyOverlay(): MockWindow {
  const wins = created.filter((win) => win.options['parent'] !== undefined);
  expect(wins).toHaveLength(1);
  return wins[0]!;
}

/** Dispara o resolve de loadOverlay e espera o microtask do .then. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function makeHost(parent: MockWindow, loadOverlay?: (win: BrowserWindow) => Promise<void>) {
  const loaded: MockWindow[] = [];
  const host = new ElectronOverlayHost({
    getParent: () => asWin(parent),
    preloadPath: 'C:\\fake\\preload.cjs',
    loadOverlay:
      loadOverlay ??
      ((win) => {
        loaded.push(win as unknown as MockWindow);
        return Promise.resolve();
      }),
  });
  return { host, loaded };
}

beforeEach(() => {
  created.length = 0;
});

describe('isMediaActiveStatus', () => {
  it('mídias ativas mantêm o HUD; idle/missing_binary liberam', () => {
    const active: PlayerStatus[] = ['loading', 'buffering', 'playing', 'paused', 'ended', 'error'];
    for (const status of active) expect(isMediaActiveStatus(status)).toBe(true);
    expect(isMediaActiveStatus('idle')).toBe(false);
    expect(isMediaActiveStatus('missing_binary')).toBe(false);
  });
});

describe('ElectronOverlayHost', () => {
  it('ensure cria a Overlay filha da viewport: transparente, sem moldura, focável, mesmo preload', async () => {
    const parent = new MockBrowserWindow({ x: 100, y: 50, width: 640, height: 360 });
    const { host, loaded } = makeHost(parent);
    host.applyStatus('playing');
    const win = host.getWindow();
    expect(win).not.toBeNull();
    const overlay = onlyOverlay();
    expect(overlay.options['parent']).toBe(parent);
    expect(overlay.options['frame']).toBe(false);
    expect(overlay.options['transparent']).toBe(true);
    expect(overlay.options['hasShadow']).toBe(false);
    expect(overlay.options['skipTaskbar']).toBe(true);
    expect(overlay.options['focusable']).toBe(true);
    expect(overlay.options['show']).toBe(false);
    expect(overlay.options['webPreferences']).toMatchObject({
      preload: 'C:\\fake\\preload.cjs',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    });
    // nasce exatamente sobre a viewport (bounds atuais da pai)
    expect(overlay.bounds).toEqual({ x: 100, y: 50, width: 640, height: 360 });
    // conteúdo: rota do bundle carregada na janela criada
    expect(loaded).toHaveLength(1);
    await flush();
    // viewport visível + mídia ativa → mostra após o load
    expect(overlay.shownInactive).toBe(1);
  });

  it('B6: nasce com os cinco flags de interação false e syncBounds mantém o toggle setResizable', () => {
    const parent = new MockBrowserWindow({ x: 0, y: 0, width: 640, height: 360 });
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    // janela puramente espelho: usuário não arrasta nem redimensiona o HUD
    expect(overlay.options['resizable']).toBe(false);
    expect(overlay.options['movable']).toBe(false);
    expect(overlay.options['minimizable']).toBe(false);
    expect(overlay.options['maximizable']).toBe(false);
    expect(overlay.options['fullscreenable']).toBe(false);
    // syncBounds (move da viewport): bounds sincronizam sem erro e o
    // toggle setResizable(true)→setBounds→setResizable(false) sempre fecha
    // com resizable:false para o usuário
    parent.bounds = { x: 50, y: 60, width: 800, height: 450 };
    for (const listener of parent.listeners.get('move') ?? []) listener();
    expect(overlay.bounds).toEqual({ x: 50, y: 60, width: 800, height: 450 });
    expect(overlay.resizableCalls).toEqual([true, false]);
  });

  it('ensure sem viewport não cria janela', () => {
    const host = new ElectronOverlayHost({
      getParent: () => null,
      preloadPath: 'preload.cjs',
      loadOverlay: () => Promise.resolve(),
    });
    expect(host.ensure()).toBeNull();
    expect(created).toHaveLength(0);
  });

  it('applyStatus: cria com mídia ativa (idempotente) e libera em idle/missing_binary', async () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    host.applyStatus('playing');
    expect(created.filter((win) => win.options['parent'] !== undefined)).toHaveLength(1);
    const overlay = onlyOverlay();
    host.applyStatus('idle');
    expect(overlay.destroyed).toBe(true);
    expect(host.getWindow()).toBeNull();
    // recreate após novo play
    host.applyStatus('playing');
    expect(created.filter((win) => win.options['parent'] !== undefined)).toHaveLength(2);
    host.applyStatus('missing_binary');
    expect(host.getWindow()).toBeNull();
    await flush();
  });

  it('move/resize da viewport reaplica os bounds da Overlay e moveTop', () => {
    const parent = new MockBrowserWindow({ x: 0, y: 0, width: 320, height: 180 });
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    parent.bounds = { x: 300, y: 200, width: 640, height: 360 };
    for (const event of ['move', 'resize']) {
      for (const listener of parent.listeners.get(event) ?? []) listener();
    }
    expect(overlay.bounds).toEqual({ x: 300, y: 200, width: 640, height: 360 });
    expect(overlay.movedTop).toBe(2);
  });

  it('enter/leave-full-screen da viewport sincroniza bounds e moveTop acima da viewport', () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    parent.bounds = { x: 0, y: 0, width: 1920, height: 1080 };
    for (const event of ['enter-full-screen', 'leave-full-screen']) {
      for (const listener of parent.listeners.get(event) ?? []) listener();
    }
    expect(overlay.bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(overlay.movedTop).toBe(2);
  });

  it('show/hide da viewport espelha a visibilidade da Overlay (só com mídia ativa)', async () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    await flush();
    expect(overlay.shownInactive).toBe(1);
    // viewport escondida (bounds.visible=false da UI): Overlay esconde
    for (const listener of parent.listeners.get('hide') ?? []) listener();
    expect(overlay.hidden).toBe(1);
    // viewport volta: Overlay reaparece
    for (const listener of parent.listeners.get('show') ?? []) listener();
    expect(overlay.shownInactive).toBe(2);
    // sem mídia ativa, show da viewport não mostra a Overlay
    host.applyStatus('idle');
    parent.visible = true;
    for (const listener of parent.listeners.get('show') ?? []) listener();
    expect(host.getWindow()).toBeNull();
  });

  it('viewport destruída derruba a Overlay e desassina os eventos', () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    expect((parent.listeners.get('move') ?? []).length).toBe(1);
    parent.destroy();
    expect(host.getWindow()).toBeNull();
    expect(overlay.destroyed).toBe(true);
    expect(parent.listeners.get('move') ?? []).toEqual([]);
  });

  it('destroy destrói a janela e desassina todos os eventos da viewport', () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    host.destroy();
    expect(overlay.destroyed).toBe(true);
    for (const event of ['move', 'resize', 'enter-full-screen', 'leave-full-screen', 'show', 'hide', 'closed']) {
      expect(parent.listeners.get(event) ?? []).toHaveLength(0);
    }
    expect(host.getWindow()).toBeNull();
    // idempotente
    host.destroy();
  });

  it('load que falha não derruba o processo e não mostra a janela', async () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent, () => Promise.reject(new Error('frontend ausente')));
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    await flush();
    expect(overlay.destroyed).toBe(false);
    expect(overlay.shownInactive).toBe(0);
  });

  it('viewport escondida no load: Overlay não é mostrada até a viewport voltar', async () => {
    const parent = new MockBrowserWindow({});
    parent.visible = false;
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlay = onlyOverlay();
    await flush();
    expect(overlay.shownInactive).toBe(0);
    for (const listener of parent.listeners.get('show') ?? []) listener();
    expect(overlay.shownInactive).toBe(1);
  });

  it('closed atrasado da janela antiga não órfã a Overlay recriada (N1)', () => {
    const parent = new MockBrowserWindow({});
    const { host } = makeHost(parent);
    host.applyStatus('playing');
    const overlays = created.filter((win) => win.options['parent'] !== undefined);
    const old = overlays[0]!;
    const closedListener = old.listeners.get('closed')![0]!;
    host.destroy();
    // recriação rápida após destroy
    host.applyStatus('playing');
    const fresh = host.getWindow();
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(old);
    // evento `closed` atrasado da janela destruída: não pode limpar a nova
    closedListener();
    expect(host.getWindow()).toBe(fresh);
  });

  it('detach usa o parent guardado: off() não vai para a viewport recriada (N2)', () => {
    const parentA = new MockBrowserWindow({});
    const parentB = new MockBrowserWindow({});
    let current: MockWindow = parentA;
    const host = new ElectronOverlayHost({
      getParent: () => asWin(current),
      preloadPath: 'preload.cjs',
      loadOverlay: () => Promise.resolve(),
    });
    host.applyStatus('playing'); // listeners registrados em parentA
    expect(parentA.listeners.get('move') ?? []).toHaveLength(1);
    current = parentB; // viewport recriada entre attach e detach
    host.destroy();
    // o off() foi para parentA (guardado no attach), não para parentB
    expect(parentA.listeners.get('move') ?? []).toHaveLength(0);
    expect(host.getWindow()).toBeNull();
  });

  it('notifyParentReady: no-op sem mídia ativa; nasce quando o pai aparece após o primeiro loading (N4)', async () => {
    let parent: MockWindow | null = null;
    const host = new ElectronOverlayHost({
      getParent: () => (parent === null ? null : asWin(parent)),
      preloadPath: 'preload.cjs',
      loadOverlay: () => Promise.resolve(),
    });
    // sem mídia ativa: no-op, sem janela
    host.notifyParentReady();
    expect(host.getWindow()).toBeNull();
    expect(created).toHaveLength(0);
    // primeiro play: `loading` antes da viewport existir → ensure falha
    host.applyStatus('loading');
    expect(host.getWindow()).toBeNull();
    // viewport criada: notifyParentReady nasce o HUD imediatamente
    parent = new MockBrowserWindow({ x: 0, y: 0, width: 640, height: 360 });
    host.notifyParentReady();
    expect(host.getWindow()).not.toBeNull();
    await flush();
    // sem mídia ativa de novo: notifyParentReady não recria
    host.applyStatus('idle');
    host.notifyParentReady();
    expect(host.getWindow()).toBeNull();
  });
});