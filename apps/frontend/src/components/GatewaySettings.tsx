import { FormEvent, useCallback, useEffect, useState } from 'react';
import type { GatewayStatus, IptvBridgeApi } from '@m3udeck/contracts';
import QRCode from 'qrcode';

interface GatewaySettingsProps {
  bridge: IptvBridgeApi;
}

/** Porta default exibida antes do primeiro getStatus (espelha o backend). */
const DEFAULT_PORT = 8787;
/** Quantos chars iniciais do token são exibidos mascarados. */
const TOKEN_VISIBLE_PREFIX = 8;
/** Tamanho da "cauda" mascarada do token (não revela o comprimento real). */
const TOKEN_MASK_LENGTH = 24;

function maskToken(token: string): string {
  const prefix = token.slice(0, TOKEN_VISIBLE_PREFIX);
  return `${prefix}${'•'.repeat(TOKEN_MASK_LENGTH)}`;
}

/**
 * Seção "Compartilhar biblioteca na rede local" (Gateway/BFF, ADR-004 §2)
 * nas Configurações: toggle opt-in (off por padrão), porta com validação,
 * token mascarado com copiar/rotacionar, QR Code + URL LAN para pareamento
 * do futuro app Mobile e status do servidor (ligado/desligado, erro de
 * bind). O token nunca é logado nem exibido por inteiro.
 */
export function GatewaySettings({ bridge }: GatewaySettingsProps) {
  const [status, setStatus] = useState<GatewayStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [portDraft, setPortDraft] = useState(String(DEFAULT_PORT));
  const [portError, setPortError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied'>('idle');
  const [qrDataUri, setQrDataUri] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  // Estado inicial + inscrição em mudanças (canal opcional em preloads
  // antigos: o componente degrada graciosamente sem `onStateChanged`).
  useEffect(() => {
    let alive = true;
    const apply = (next: GatewayStatus): void => {
      if (!alive) return;
      setStatus(next);
      setPortDraft(String(next.port));
      setPortError(null);
    };
    bridge.gateway
      .getStatus()
      .then(apply)
      .catch(() => undefined);
    const unsubscribe = bridge.gateway.onStateChanged?.(apply);
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [bridge]);

  // QR de pareamento: gerado no frontend a partir da URL LAN do backend
  // (SVG puro — sem canvas, funciona em qualquer contexto). O token NÃO vai
  // para o QR (ADR-004: token somente via header Bearer). Só exibido com o
  // servidor de fato escutando (running) — em falha de bind ninguém escuta
  // a URL e escaneá-la não levaria a lugar nenhum.
  const pairingUrl = status?.running ? status.url : null;
  useEffect(() => {
    if (pairingUrl == null) {
      setQrDataUri(null);
      return;
    }
    let alive = true;
    QRCode.toString(pairingUrl, { type: 'svg', margin: 1, width: 176 })
      .then((svg) => {
        if (alive) setQrDataUri(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      })
      .catch(() => {
        if (alive) setQrDataUri(null);
      });
    return () => {
      alive = false;
    };
  }, [pairingUrl]);

  const applyStatus = useCallback((next: GatewayStatus) => {
    setStatus(next);
    setPortDraft(String(next.port));
    setPortError(null);
  }, []);

  const onToggle = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      applyStatus(await bridge.gateway.setEnabled(enabled));
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const onPortSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const raw = portDraft.trim();
    if (!/^\d+$/.test(raw)) {
      setPortError('Porta inválida. Use um inteiro entre 1 e 65535.');
      return;
    }
    const port = Number(raw);
    if (port < 1 || port > 65535) {
      setPortError('Porta inválida. Use um inteiro entre 1 e 65535.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      applyStatus(await bridge.gateway.setPort(port));
      setMessage({ tone: 'ok', text: `Porta atualizada para ${port}.` });
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const onRotate = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    setCopyState('idle');
    try {
      applyStatus(await bridge.gateway.rotateToken());
      setMessage({ tone: 'ok', text: 'Novo token gerado.' });
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const onCopy = async (): Promise<void> => {
    if (status == null || status.token === '') return;
    try {
      await navigator.clipboard.writeText(status.token);
      setCopyState('copied');
      setMessage({ tone: 'ok', text: 'Token copiado.' });
    } catch {
      setMessage({ tone: 'error', text: 'Não foi possível copiar o token.' });
    }
  };

  const enabled = status?.enabled ?? false;
  const running = status?.running ?? false;
  const token = status?.token ?? '';
  const bindError = status?.error ?? null;

  return (
    <section className="gateway-settings" aria-label="Compartilhar biblioteca na rede local" data-testid="gateway-settings">
      <h2>Rede local</h2>

      <label className="field checkbox-field">
        <input
          data-testid="gateway-toggle"
          type="checkbox"
          checked={enabled}
          disabled={busy || status == null}
          onChange={(event) => void onToggle(event.target.checked)}
        />
        <span>Compartilhar biblioteca na rede local</span>
      </label>

      {status == null ? (
        <p className="gateway-hint" data-testid="gateway-loading">
          Carregando estado do gateway…
        </p>
      ) : (
        <>
          <p className="gateway-status" data-testid="gateway-status" role="status">
            {enabled
              ? running
                ? `Ligado — escutando na porta ${status.port}.`
                : bindError != null
                  ? 'Ligado — falha ao iniciar.'
                  : 'Ligado — iniciando servidor…'
              : 'Desligado — a biblioteca não é visível na rede.'}
          </p>

          {bindError != null ? (
            <p className="gateway-error" data-testid="gateway-error" role="alert">
              Erro ao iniciar o servidor: {bindError}
            </p>
          ) : null}

          {enabled ? (
            <>
              <form className="gateway-port-row" data-testid="gateway-port-form" onSubmit={(event) => void onPortSubmit(event)}>
                <label className="field">
                  <span>Porta</span>
                  <input
                    data-testid="gateway-port"
                    type="text"
                    inputMode="numeric"
                    value={portDraft}
                    aria-invalid={portError != null}
                    aria-describedby={portError != null ? 'gateway-port-error' : undefined}
                    onChange={(event) => {
                      setPortDraft(event.target.value);
                      setPortError(null);
                    }}
                  />
                </label>
                <button type="submit" disabled={busy}>
                  Aplicar porta
                </button>
                {portError != null ? (
                  <span className="gateway-error" id="gateway-port-error" role="alert" data-testid="gateway-port-error">
                    {portError}
                  </span>
                ) : null}
              </form>

              <div className="gateway-token-row">
                <span className="field">
                  <span>Token de acesso</span>
                  <code className="gateway-token" data-testid="gateway-token" title="Token mascarado — use copiar para obter o valor completo">
                    {maskToken(token)}
                  </code>
                </span>
                <button type="button" data-testid="gateway-copy-btn" aria-label="Copiar token de acesso" disabled={busy || token === ''} onClick={() => void onCopy()}>
                  {copyState === 'copied' ? 'Copiado' : 'Copiar'}
                </button>
                <button type="button" data-testid="gateway-rotate-btn" disabled={busy} onClick={() => void onRotate()}>
                  Gerar novo token
                </button>
              </div>

              <div className="gateway-pairing">
                {pairingUrl != null && qrDataUri != null ? (
                  <>
                    <img
                      className="gateway-qr"
                      data-testid="gateway-qr"
                      src={qrDataUri}
                      width={176}
                      height={176}
                      alt={`QR Code de pareamento: ${pairingUrl}`}
                    />
                    <p className="gateway-url" data-testid="gateway-url">
                      {pairingUrl}
                    </p>
                  </>
                ) : (
                  <p className="gateway-hint" data-testid="gateway-url-pending">
                    {pairingUrl == null
                      ? !running
                        ? 'O QR de pareamento aparece quando o servidor estiver no ar.'
                        : 'IP local não resolvido — o QR de pareamento aparece quando a rede for detectada.'
                      : 'Gerando QR de pareamento…'}
                  </p>
                )}
                <p className="gateway-hint">
                  Escaneie com o futuro app Mobile para parear. Último pareamento: nenhum registrado.
                </p>
              </div>
            </>
          ) : null}

          {message != null ? (
            <p className={`manager-message ${message.tone}`} data-testid="gateway-message" role="status">
              {message.text}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
