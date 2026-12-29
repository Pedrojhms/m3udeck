import type { IptvBridgeApi } from '@m3udeck/contracts';

/**
 * Mirror tipado local do evento de progresso de sync em escala.
 *
 * Proposta de contract-change pendente com o Tech Lead (ver comentário do card
 * t_f3d6eeae): quando `packages/contracts/` ganhar `PlaylistSyncPhase`,
 * `PlaylistSyncProgress` e `IptvBridgeApi.playlists.onSyncProgress`, este
 * arquivo é substituído pelo import de `@m3udeck/contracts` — os campos são
 * idênticos à proposta, nenhuma mudança de comportamento é necessária.
 */
export type PlaylistSyncPhase = 'download' | 'parse' | 'persist';

export interface PlaylistSyncProgress {
  sourceId: string;
  phase: PlaylistSyncPhase;
  /** Bytes recebidos no download remoto até o momento (fase 'download'). */
  receivedBytes?: number;
  /** Tamanho total esperado do download, quando conhecido (Content-Length). */
  totalBytes?: number;
  /** Itens já parseados/classificados no stream (fases 'parse'/'persist'). */
  parsedCount?: number;
}

/**
 * Extensão do contrato apenas no renderer: o preload expõe `onSyncProgress`
 * quando o evento está ligado no backend; antes disso o método pode estar
 * ausente e a UI degrada graciosamente (sem barra, sem erro).
 */
export interface IptvBridgeApiWithProgress extends IptvBridgeApi {
  playlists: IptvBridgeApi['playlists'] & {
    onSyncProgress?: (listener: (progress: PlaylistSyncProgress) => void) => () => void;
  };
}