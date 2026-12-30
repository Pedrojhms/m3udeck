/**
 * Gateway/BFF local (ADR-004 §2): estado da camada de rede opcional do
 * Desktop, exposto às Configurações via IPC. O token é exibido mascarado
 * (com copiar) na UI e nunca vai para logs.
 */
export interface GatewayStatus {
  /** Toggle "Compartilhar biblioteca na rede local" (off por padrão). */
  enabled: boolean;
  /** Servidor efetivamente escutando na porta configurada. */
  running: boolean;
  /** Porta configurada do gateway (default 8787). */
  port: number;
  /** Endereço de bind (default `0.0.0.0` — bind consciente de LAN/firewall). */
  host: string;
  /** Token Bearer local (gerado no primeiro enable, rotacionável nas Configurações). */
  token: string;
  /** URL de pareamento LAN (`http://<ip-lan>:<port>`); null quando o IP não foi resolvido. */
  url: string | null;
  /** Último erro de bind/inicialização; null quando não há. */
  error: string | null;
}

/**
 * Configuração do gateway persistida nas settings do Store (settings.json).
 * O token é gerado no primeiro enable e rotacionado sob demanda; nunca é
 * logado nem exposto além do IPC local.
 */
export interface GatewaySettings {
  enabled: boolean;
  port: number;
  token: string;
}