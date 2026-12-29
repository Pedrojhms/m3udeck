import { useEffect, useRef, useState } from 'react';
import type { IptvBridgeApi, PlayerState } from '@m3udeck/contracts';

/**
 * Assina o estado do player via `player.onStateChanged` e o estado inicial.
 *
 * `revision` é um contador monotônico do contrato M2: snapshots mais antigos
 * que o último aplicado não regredem o estado (proteção contra entrega fora
 * de ordem entre o `getState` inicial e o primeiro evento).
 */
export function usePlayerState(bridge: IptvBridgeApi): PlayerState | null {
  const [state, setState] = useState<PlayerState | null>(null);
  const revisionRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;

    const apply = (snapshot: PlayerState): void => {
      if (!active) return;
      if (
        snapshot.revision != null &&
        revisionRef.current != null &&
        snapshot.revision < revisionRef.current
      ) {
        return; // snapshot mais antigo que o último aplicado: não regredir.
      }
      if (snapshot.revision != null) revisionRef.current = snapshot.revision;
      setState(snapshot);
    };

    bridge.player
      .getState()
      .then(apply)
      .catch(() => undefined);
    const unsubscribe = bridge.player.onStateChanged(apply);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  return state;
}
