import { useEffect, useRef, type RefObject } from 'react';
import type { IptvBridgeApi, PlayerViewportBounds } from '@m3udeck/contracts';

type RafHandle = number;

function sameBounds(a: PlayerViewportBounds, b: PlayerViewportBounds): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.visible === b.visible
  );
}

/**
 * Mantém a viewport do player sincronizada com o motor nativo (`mpv`):
 * observa o elemento com `ResizeObserver` e também resize/scroll da janela,
 * mede com `getBoundingClientRect` e envia os bounds via `player.setViewport`.
 *
 * Convenção de coordenadas (contrato M2): `x`/`y` são CSS pixels (DIPs)
 * relativos à área de conteúdo da janela, direto de `getBoundingClientRect()`;
 * o processo Main arredonda e converte para coordenadas de tela. `width`/
 * `height` são o tamanho medido; `visible` é falso quando a região está
 * colapsada (0×0), caso em que o motor deve esconder a janela.
 *
 * `syncKey` é uma chave do contexto do motor (ex.: disponível × bloqueado por
 * `missing_binary`): quando muda, as bounds são reenviadas mesmo idênticas,
 * pois o motor pode ter rejeitado o último envio sem que o retângulo mude.
 *
 * `visible` (padrão `true`) é um override da região: falso (ex.: placeholder
 * de estado vazio cobrindo a viewport) faz o motor esconder a janela nativa
 * mesmo com retângulo válido. A mudança de visibilidade deve vir junto de uma
 * mudança de `syncKey` para forçar o reenvio.
 *
 * Erros do `setViewport` não marcam as bounds como enviadas: enquanto o motor
 * rejeita (ex.: `missing_binary`), a próxima medição ou mudança de `syncKey`
 * reenvia as mesmas bounds. Envios em voo não são duplicados: medições
 * intermediárias ficam pendentes e são reenviadas ao concluir o envio atual.
 */
export function usePlayerViewport(
  bridge: IptvBridgeApi,
  ref: RefObject<HTMLElement | null>,
  syncKey: string,
  visible = true,
): void {
  // Guarda as últimas bounds CONFIRMADAS pelo motor para não repetir envios
  // idênticos (ResizeObserver dispara em qualquer mudança subpixel; o motor só
  // precisa de bordas novas). Bounds rejeitadas ficam de fora desta guarda.
  const lastSentRef = useRef<PlayerViewportBounds | null>(null);
  const syncRef = useRef<(() => void) | null>(null);
  const prevSyncKeyRef = useRef(syncKey);
  // Override de visibilidade da região (ex.: placeholder de estado vazio):
  // lido dentro de sync() a cada medição, sem recriar o observer.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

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
    // Guarda de envios em voo: eventos do ResizeObserver antes da confirmação
    // não duplicam o envio — a medição mais recente fica pendente e é
    // reenviada quando o envio atual conclui.
    let sending = false;
    let pending: PlayerViewportBounds | null = null;

    const sync = (): void => {
      if (disposed) return;
      const rect = element.getBoundingClientRect();
      const bounds: PlayerViewportBounds = {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        visible: visibleRef.current && rect.width > 0 && rect.height > 0,
      };
      const previous = lastSentRef.current;
      if (previous != null && sameBounds(previous, bounds)) {
        return;
      }
      if (sending) {
        pending = bounds;
        return;
      }
      // Só registra como enviadas após confirmação do motor: uma bounds
      // rejeitada permanece pendente e a próxima medição/syncKey reenvia.
      sending = true;
      void bridge.player.setViewport(bounds).then(
        () => {
          sending = false;
          if (disposed) return;
          lastSentRef.current = bounds;
          const next = pending;
          pending = null;
          if (next != null) sync();
        },
        () => {
          sending = false;
          if (disposed) return;
          const next = pending;
          pending = null;
          if (next != null) sync();
        },
      );
    };

    const schedule = (): void => {
      if (frame != null) return;
      frame = raf(() => {
        frame = null;
        sync();
      });
    };

    syncRef.current = sync;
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
      syncRef.current = null;
    };
  }, [bridge, ref]);

  // Mudanças de status/diagnóstico do motor (ex.: missing_binary resolvido)
  // podem ter feito o motor rejeitar as bounds anteriores; como o retângulo
  // não muda, o ResizeObserver não dispara — força o reenvio quando a chave
  // muda (a primeira execução casa com a chave inicial e não reenvia).
  useEffect(() => {
    if (prevSyncKeyRef.current === syncKey) return;
    prevSyncKeyRef.current = syncKey;
    lastSentRef.current = null;
    syncRef.current?.();
  }, [syncKey]);
}
