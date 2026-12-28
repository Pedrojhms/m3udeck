import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
  // O stub de fullscreen começa limpo em cada teste.
  fullscreenElement = null;
});

// jsdom não tem layout: fornece um viewport estável para a virtualização.
Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() {
    return 600;
  },
});
Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get() {
    return 900;
  },
});
HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(): DOMRect {
  return {
    width: 900,
    height: 600,
    top: 0,
    right: 900,
    bottom: 600,
    left: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
};

// Stub de ResizeObserver: dispara o callback imediatamente no observe e
// permite re-disparo manual via triggerResizeObservers().
const observerCallbacks: Set<ResizeObserverCallback> = new Set();

class ResizeObserverStub {
  constructor(callback: ResizeObserverCallback) {
    observerCallbacks.add(callback);
    callback([], this as unknown as ResizeObserver);
  }

  observe(): void {
    /* noop: callback já disparado no construtor */
  }

  unobserve(): void {
    /* noop */
  }

  disconnect(): void {
    /* noop */
  }
}

globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

export function triggerResizeObservers(): void {
  for (const callback of [...observerCallbacks]) {
    callback([], {} as ResizeObserver);
  }
}

// Stub da Fullscreen API (jsdom não implementa): requestFullscreen/exitFullscreen
// alternam document.fullscreenElement e disparam 'fullscreenchange', permitindo
// testar o botão de tela cheia do player.
let fullscreenElement: Element | null = null;

Object.defineProperty(Document.prototype, 'fullscreenElement', {
  configurable: true,
  get() {
    return fullscreenElement;
  },
});

function enterFullscreen(element: Element): void {
  fullscreenElement = element;
  document.dispatchEvent(new Event('fullscreenchange'));
}

HTMLElement.prototype.requestFullscreen = function requestFullscreen(): Promise<void> {
  enterFullscreen(this);
  return Promise.resolve();
};

Document.prototype.exitFullscreen = function exitFullscreen(): Promise<void> {
  fullscreenElement = null;
  document.dispatchEvent(new Event('fullscreenchange'));
  return Promise.resolve();
};
