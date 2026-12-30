import { useEffect, useState } from 'react';
import type { IptvBridgeApi, PlayerViewState } from '@m3udeck/contracts';

/** Estado de view padrão (teatro/tela cheia desligados) antes da primeira leitura. */
const DEFAULT_VIEW_STATE: PlayerViewState = { theater: false, fullscreen: false };

/**
 * Estado de view do player (teatro/tela cheia) publicado pela janela principal
 * via `PLAYER_VIEW_STATE` (PLAYER-OVERLAY-FE). A janela Overlay consulta o
 * estado atual ao montar (`getViewState`) e assina as mudanças
 * (`onViewStateChange`); preloads antigos sem os métodos opcionais degradam
 * para o estado padrão.
 */
export function usePlayerViewState(bridge: IptvBridgeApi): PlayerViewState {
  const [viewState, setViewState] = useState<PlayerViewState>(DEFAULT_VIEW_STATE);

  useEffect(() => {
    let active = true;
    bridge.player
      .getViewState?.()
      .then((state) => {
        if (active) setViewState(state);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.player.onViewStateChange?.((state) => {
      if (active) setViewState(state);
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [bridge]);

  return viewState;
}
