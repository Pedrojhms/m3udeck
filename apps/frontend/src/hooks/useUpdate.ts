import { useCallback, useEffect, useState } from 'react';
import type { IptvBridgeApi, UpdateCheckResult, UpdateStatus } from '@m3udeck/contracts';

/**
 * Estado do ciclo de atualização para o aviso in-app (M4): snapshot da
 * checagem, status corrente, progresso de download (NSIS) e inscrição viva
 * em `update.onStateChanged` (removida no unmount).
 */
export interface UpdateState {
  result: UpdateCheckResult | null;
  status: UpdateStatus;
  /** Progresso de download (0-100) durante `'downloading'`; `null` fora disso. */
  progressPercent: number | null;
  /** Aviso de erro já dispensado pelo usuário. */
  errorDismissed: boolean;
  install: () => void;
  openReleasePage: () => void;
  dismissError: () => void;
}

/**
 * No mount chama `bridge.update.check()` e assina `update.onStateChanged`
 * para acompanhar status/progresso; no unmount cancela a inscrição.
 */
export function useUpdate(bridge: IptvBridgeApi): UpdateState {
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [status, setStatus] = useState<UpdateStatus>('idle');
  const [progressPercent, setProgressPercent] = useState<number | null>(null);
  const [errorDismissed, setErrorDismissed] = useState(false);

  useEffect(() => {
    let active = true;

    const unsubscribe = bridge.update.onStateChanged((event) => {
      if (!active) return;
      setStatus(event.status);
      setProgressPercent(event.progressPercent);
      if (event.result != null) setResult(event.result);
    });

    bridge.update
      .check()
      .then((snapshot) => {
        if (!active) return;
        setResult(snapshot);
        setStatus(snapshot.status);
      })
      .catch(() => {
        if (active) setStatus('error');
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  const install = useCallback(() => {
    bridge.update.install().catch(() => setStatus('error'));
  }, [bridge]);

  const openReleasePage = useCallback(() => {
    bridge.update.openReleasePage().catch(() => setStatus('error'));
  }, [bridge]);

  const dismissError = useCallback(() => {
    setErrorDismissed(true);
  }, []);

  return { result, status, progressPercent, errorDismissed, install, openReleasePage, dismissError };
}