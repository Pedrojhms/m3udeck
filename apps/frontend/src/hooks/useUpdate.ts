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
  /**
   * Motivo real da última falha de `install()` capturado da rejeição da
   * Promise — usado quando não há `event.result` prévio com `error` preenchido
   * (o banner então exibe este motivo em vez de uma mensagem genérica).
   */
  installError: string | null;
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
  const [installError, setInstallError] = useState<string | null>(null);
  const [errorDismissed, setErrorDismissed] = useState(false);

  useEffect(() => {
    let active = true;

    const unsubscribe = bridge.update.onStateChanged((event) => {
      if (!active) return;
      setStatus(event.status);
      setProgressPercent(event.progressPercent);
      if (event.result != null) setResult(event.result);
      // Um evento fora de 'error' supera a falha anterior: o motivo capturado
      // da rejeição não pode sobreviver à tentativa seguinte.
      if (event.status !== 'error') setInstallError(null);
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
    setInstallError(null);
    bridge.update
      .install()
      .catch((error: unknown) => {
        // Preserva o motivo real da rejeição: quando não há `event.result`
        // prévio com `error`, o banner exibe esta mensagem em vez de esconder
        // a falha atrás de um texto genérico.
        setInstallError(error instanceof Error ? error.message : String(error));
        setStatus('error');
      });
  }, [bridge]);

  const openReleasePage = useCallback(() => {
    bridge.update.openReleasePage().catch(() => setStatus('error'));
  }, [bridge]);

  const dismissError = useCallback(() => {
    setErrorDismissed(true);
  }, []);

  return {
    result,
    status,
    progressPercent,
    installError,
    errorDismissed,
    install,
    openReleasePage,
    dismissError,
  };
}