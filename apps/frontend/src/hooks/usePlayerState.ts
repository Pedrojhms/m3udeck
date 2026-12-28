import { useEffect, useState } from 'react';
import type { IptvBridgeApi, PlayerState } from '@iptv/contracts';

/** Assina o estado do player via `player.onStateChanged` e o estado inicial. */
export function usePlayerState(bridge: IptvBridgeApi): PlayerState | null {
  const [state, setState] = useState<PlayerState | null>(null);
  useEffect(() => {
    let active = true;
    bridge.player
      .getState()
      .then((snapshot) => {
        if (active) setState(snapshot);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.player.onStateChanged((snapshot) => {
      if (active) setState(snapshot);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);
  return state;
}