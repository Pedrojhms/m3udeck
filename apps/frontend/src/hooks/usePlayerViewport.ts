import { useEffect, useRef, type RefObject } from 'react';
import type { IptvBridgeApi, PlayerViewportBounds } from '@iptv/contracts';

type RafHandle = number;

/**
 * Mantém a viewport do player sincronizada com o motor nativo (`mpv`):
 * observa o elemento com `ResizeObserver` e também resize/scroll da janela,
 * mede com `getBoundingClientRect` e envia os bounds via `player.setViewport`.
 *
 * Convenção de coordenadas: `x`/`y` são relativos ao documento (incluem o
 * scroll); `width`/`height` são o tamanho medido; `visible` é falso quando a
 * região está colapsada (0×0), caso em que o motor deve esconder a janela.
 *
 * Erros do `setViewport` são ignorados de propósito: o motor pode ainda não
 * estar destravado (ex.: `missing_binary`) e a próxima medição reenvia.
 */
export function usePlayerViewport(bridge: IptvBridgeApi, ref: RefObject<HTMLElement | null>): void {
  // Guarda o último envio para não repetir bounds idênticas (ResizeObserver
  // dispara em qualquer mudança subpixel; o motor só precisa de bordas novas).
  const lastSentRef = useRef<PlayerViewportBounds | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (callback: FrameRequestCallback): RafHandle => {
            const handle = setTimeout(() => callback(performance.now()), 16);
            return handle as unknown as RafHandle;
          };
    const cancelRaf =
      typeof cancelAnimationFrame === 'function'
        ? cancelAnimationFrame
        : (handle: RafHandle): void => {
            clearTimeout(handle);
          };

    let disposed = false;
    let frame: RafHandle | null = null;

    const sync = (): void => {
      if (disposed) return;
      const rect = element.getBoundingClientRect();
      const bounds: PlayerViewportBounds = {
        x: rect.left + window.scrollX,
        y: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height,
        visible: rect.width > 0 && rect.height > 0,
      };
      const previous = lastSentRef.current;
      if (
        previous != null &&
        previous.x === bounds.x &&
        previous.y === bounds.y &&
        previous.width === bounds.width &&
        previous.height === bounds.height &&
        previous.visible === bounds.visible
      ) {
        return;
      }
      lastSentRef.current = bounds;
      void bridge.player.setViewport(bounds).catch(() => undefined);
    };

    const schedule = (): void => {
      if (frame != null) return;
      frame = raf(() => {
        frame = null;
        sync();
      });
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    sync(); // Medição inicial imediata.

    return () => {
      disposed = true;
      if (frame != null) cancelRaf(frame);
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      lastSentRef.current = null;
    };
  }, [bridge, ref]);
}