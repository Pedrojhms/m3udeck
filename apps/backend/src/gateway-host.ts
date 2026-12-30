import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import type { GatewaySettings, GatewayStatus } from '@m3udeck/contracts';
import type { CatalogService, PlaylistService, Store } from '@m3udeck/core';
import type { GatewayServer } from '@m3udeck/gateway';

/** Porta default do gateway (decisão fechada do card M6-GW-BE). */
export const GATEWAY_DEFAULT_PORT = 8787;
/** Bind default: consciente de LAN/firewall (toggle "Compartilhar na rede local"). */
export const GATEWAY_DEFAULT_HOST = '0.0.0.0';

export interface GatewayHostDeps {
  store: Store;
  playlists: PlaylistService;
  catalog: CatalogService;
  /** Versão do app exibida em GET /api/v1/info. */
  version: string;
  /** Override do bind (testes). */
  host?: string;
}

/**
 * Ciclo de vida do gateway no processo Main: lê/grava a configuração nas
 * settings do Store (settings.json), sobe/derruba o servidor Express sob
 * demanda e emite o estado para o renderer. Off por padrão — só liga quando
 * o toggle "Compartilhar biblioteca na rede local" é ativado. O token nunca
 * é logado; é gerado no primeiro enable (64 chars hex) e rotacionável.
 */
export class GatewayHost {
  private readonly deps: GatewayHostDeps;
  private readonly host: string;
  private settings: GatewaySettings;
  private server: GatewayServer | null = null;
  private lastError: string | null = null;
  private stateListener: ((status: GatewayStatus) => void) | null = null;

  constructor(deps: GatewayHostDeps) {
    this.deps = deps;
    this.host = deps.host ?? GATEWAY_DEFAULT_HOST;
    const stored = deps.store.loadSettings().gateway;
    this.settings = {
      enabled: stored?.enabled ?? false,
      port: stored?.port ?? GATEWAY_DEFAULT_PORT,
      token: stored?.token ?? '',
    };
  }

  /** Estado atual para o IPC (token incluído — a UI exibe mascarado). */
  getStatus(): GatewayStatus {
    return {
      enabled: this.settings.enabled,
      running: this.server !== null,
      port: this.settings.port,
      host: this.host,
      token: this.settings.token,
      url: this.lanUrl(),
      error: this.lastError,
    };
  }

  /** Restaura o servidor no boot quando a configuração estava ligada. */
  async restore(): Promise<void> {
    if (this.settings.enabled) await this.start();
  }

  /** Define (ou substitui) o listener de mudanças de estado — usado pelo IPC. */
  onStateChanged(listener: (status: GatewayStatus) => void): void {
    this.stateListener = listener;
  }

  async setEnabled(enabled: boolean): Promise<GatewayStatus> {
    this.settings.enabled = enabled;
    if (enabled && this.settings.token === '') {
      this.settings.token = randomBytes(32).toString('hex');
    }
    this.persist();
    if (enabled) {
      await this.start();
    } else {
      await this.stop();
    }
    return this.emit();
  }

  async setPort(port: number): Promise<GatewayStatus> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Porta inválida: ${port}. Use um inteiro entre 1 e 65535.`);
    }
    this.settings.port = port;
    this.persist();
    if (this.server !== null) await this.restart();
    return this.emit();
  }

  async rotateToken(): Promise<GatewayStatus> {
    this.settings.token = randomBytes(32).toString('hex');
    this.persist();
    if (this.server !== null) await this.restart();
    return this.emit();
  }

  /** Encerra o servidor (shutdown do app). */
  async dispose(): Promise<void> {
    await this.stop();
  }

  private persist(): void {
    this.deps.store.saveSettings({ gateway: this.settings });
  }

  private async start(): Promise<void> {
    if (this.server !== null) return;
    this.lastError = null;
    // Nitpick #8: o módulo do gateway (e o Express que ele carrega) só é
    // importado no primeiro enable — o boot do app com o gateway desligado
    // não paga o custo do import. N10: o import está DENTRO do try — uma
    // falha de import preenche lastError (a UI de falha aparece) em vez de
    // virar promise rejeitada sem tratamento no boot.
    let server: GatewayServer | null = null;
    try {
      const { createGateway } = await import('@m3udeck/gateway');
      server = createGateway({
        playlists: this.deps.playlists,
        catalog: this.deps.catalog,
        store: this.deps.store,
        token: this.settings.token,
        port: this.settings.port,
        host: this.host,
        version: this.deps.version,
      });
      await server.listen();
      this.server = server;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      if (server !== null) await server.close().catch(() => undefined);
    }
  }

  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await server.close();
  }

  private async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  private emit(): GatewayStatus {
    const status = this.getStatus();
    this.stateListener?.(status);
    return status;
  }

  /**
   * URL de pareamento LAN: melhor interface IPv4 não interna — privada
   * (10/192.168/172.16-31) e de nome físico vence interface virtual
   * (vEthernet/WSL/VMware/Hyper-V…); null se não resolvido (nitpick #7).
   */
  private lanUrl(): string | null {
    let best: { address: string; score: number } | null = null;
    for (const [name, addresses] of Object.entries(networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family !== 'IPv4' || address.internal) continue;
        const score =
          (isPrivateIPv4(address.address) ? 2 : 0) +
          (VIRTUAL_INTERFACE_PATTERN.test(name) ? 0 : 1);
        if (best === null || score > best.score) {
          best = { address: address.address, score };
        }
      }
    }
    return best === null ? null : `http://${best.address}:${this.settings.port}`;
  }
}

/** Nomes de interface virtual/composta que raramente são a LAN de pareamento. */
const VIRTUAL_INTERFACE_PATTERN =
  /vethernet|wsl|vmware|virtualbox|hyper-v|loopback|pseudo|tap|tun|ppp|bridge/i;

/** Faixas IPv4 privadas (RFC 1918). */
function isPrivateIPv4(address: string): boolean {
  if (/^10\./.test(address)) return true;
  if (/^192\.168\./.test(address)) return true;
  const match = /^172\.(\d+)\./.exec(address);
  return match !== null && Number(match[1]) >= 16 && Number(match[1]) <= 31;
}