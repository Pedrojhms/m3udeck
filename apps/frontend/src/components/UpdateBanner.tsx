import type { IptvBridgeApi } from '@m3udeck/contracts';
import { useUpdate } from '../hooks/useUpdate.js';

/**
 * Aviso in-app de atualização (M4): faixa inline no topo do .app-shell (linha 1
 * do grid, nunca position: fixed) com versão, notas da release e ação conforme
 * o formato — NSIS instala com barra de progresso; Portable abre a página da
 * release. Falha de checagem vira aviso discreto e dispensável. Não cobre o
 * título "Player" nem bloqueia o catálogo.
 *
 * Dentro do banner de atualização disponível, uma falha de instalação
 * (`status === 'error'`) é exibida no próprio banner com o motivo, um botão
 * "Tentar novamente" (re-chama `install()`) e o fallback "Baixar manualmente"
 * (`openReleasePage`). Em `'downloaded'`, além do aviso, aparece o botão
 * explícito "Reiniciar e instalar" caso o `quitAndInstall` não feche de
 * imediato.
 */
export function UpdateBanner({ bridge }: { bridge: IptvBridgeApi }) {
  const {
    result,
    status,
    progressPercent,
    installError,
    errorDismissed,
    install,
    openReleasePage,
    dismissError,
  } = useUpdate(bridge);

  if (result != null && result.updateAvailable) {
    const percent = progressPercent ?? 0;
    return (
      <div className="update-banner" data-testid="update-banner" role="status">
        <div className="update-banner-text">
          <strong>Nova versão disponível: {result.latestVersion}</strong>
          <span className="update-banner-current">Você está na {result.currentVersion}</span>
          {result.releaseNotes != null && (
            <p className="update-banner-notes" data-testid="update-release-notes">
              {result.releaseNotes}
            </p>
          )}
        </div>
        {status === 'error' ? (
          <div className="update-banner-actions" data-testid="update-install-error-zone">
            <span className="update-banner-error" data-testid="update-install-error" role="alert">
              {/* Motivo real: o `error` do último snapshot quando existe; senão o
                  motivo capturado da rejeição de `install()` (sem `event.result`
                  prévio). O genérico só aparece quando não há nenhum dos dois. */}
              {result.error ?? installError ?? 'Falha ao instalar a atualização.'}
            </span>
            <button
              type="button"
              className="primary"
              data-testid="update-retry"
              onClick={install}
            >
              Tentar novamente
            </button>
            <button type="button" data-testid="update-manual" onClick={openReleasePage}>
              Baixar manualmente
            </button>
          </div>
        ) : result.mode === 'nsis' ? (
          <div className="update-banner-actions">
            {status === 'downloading' && (
              <div
                className="update-progress"
                data-testid="update-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-label={`Baixando atualização: ${percent}%`}
              >
                <div className="update-progress-fill" style={{ width: `${percent}%` }} />
              </div>
            )}
            {status === 'downloaded' ? (
              <>
                <span className="update-banner-done" data-testid="update-downloaded">
                  Download concluído — reinicie para instalar.
                </span>
                <button
                  type="button"
                  className="primary"
                  data-testid="update-restart"
                  onClick={install}
                >
                  Reiniciar e instalar
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary"
                data-testid="update-install"
                onClick={install}
                disabled={status === 'downloading'}
              >
                {status === 'downloading' ? 'Baixando…' : 'Instalar atualização'}
              </button>
            )}
          </div>
        ) : (
          <div className="update-banner-actions">
            <button type="button" className="primary" data-testid="update-open-release" onClick={openReleasePage}>
              Obter atualização
            </button>
          </div>
        )}
      </div>
    );
  }

  if (status === 'error' && !errorDismissed) {
    return (
      <div className="update-error" data-testid="update-error" role="status">
        <span>
          Não foi possível verificar atualizações
          {result?.error != null ? `: ${result.error}` : '.'}
        </span>
        <button
          type="button"
          data-testid="update-error-dismiss"
          onClick={dismissError}
          aria-label="Dispensar aviso de atualização"
        >
          ×
        </button>
      </div>
    );
  }

  return null;
}