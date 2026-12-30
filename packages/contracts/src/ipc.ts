import type { GatewayStatus } from './gateway.js';
import type {
  CatalogPage,
  CatalogQuery,
  CreatePlaylistSourceInput,
  GroupSummary,
  MediaCategory,
  PlaylistSource,
  PlaylistSyncProgress,
  SyncPlaylistResult,
  UpdatePlaylistSourceInput,
} from './playlist.js';
import type {
  EngineDiagnostics,
  PlayerState,
  PlayerViewportBounds,
  PlayMediaRequest,
} from './player.js';
import type { UpdateCheckResult, UpdateStateChangedEvent } from './update.js';

export const IPTV_API_GLOBAL_KEY = 'iptvApi' as const;

export const IPC_CHANNELS = {
  // Playlists & Catalog
  PLAYLIST_LIST_SOURCES: 'iptv:playlist:list-sources',
  PLAYLIST_ADD_SOURCE: 'iptv:playlist:add-source',
  PLAYLIST_UPDATE_SOURCE: 'iptv:playlist:update-source',
  PLAYLIST_REMOVE_SOURCE: 'iptv:playlist:remove-source',
  PLAYLIST_SYNC_SOURCE: 'iptv:playlist:sync-source',
  PLAYLIST_PICK_LOCAL_FILE: 'iptv:playlist:pick-local-file',
  CATALOG_QUERY: 'iptv:catalog:query',
  CATALOG_GROUPS: 'iptv:catalog:groups',
  CATALOG_TOGGLE_FAVORITE: 'iptv:catalog:toggle-favorite',

  // Native Player (mpv)
  PLAYER_DIAGNOSTICS: 'iptv:player:diagnostics',
  PLAYER_SET_BINARY_PATH: 'iptv:player:set-binary-path',
  PLAYER_PICK_BINARY: 'iptv:player:pick-binary',
  PLAYER_PLAY: 'iptv:player:play',
  PLAYER_PAUSE: 'iptv:player:pause',
  PLAYER_RESUME: 'iptv:player:resume',
  PLAYER_STOP: 'iptv:player:stop',
  PLAYER_SEEK: 'iptv:player:seek',
  PLAYER_SET_VOLUME: 'iptv:player:set-volume',
  PLAYER_SET_MUTED: 'iptv:player:set-muted',
  PLAYER_SELECT_TRACK: 'iptv:player:select-track',
  PLAYER_SET_VIEWPORT: 'iptv:player:set-viewport',
  PLAYER_GET_STATE: 'iptv:player:get-state',

  // Update (GitHub Releases)
  UPDATE_CHECK: 'iptv:update:check',
  UPDATE_GET_STATE: 'iptv:update:get-state',
  UPDATE_INSTALL: 'iptv:update:install',
  UPDATE_OPEN_RELEASE: 'iptv:update:open-release',

  // Gateway/BFF local (ADR-004 §2 — opt-in "Compartilhar biblioteca na rede local")
  GATEWAY_GET_STATUS: 'iptv:gateway:get-status',
  GATEWAY_SET_ENABLED: 'iptv:gateway:set-enabled',
  GATEWAY_SET_PORT: 'iptv:gateway:set-port',
  GATEWAY_ROTATE_TOKEN: 'iptv:gateway:rotate-token',

  // Events (Main -> Renderer)
  PLAYER_STATE_CHANGED: 'iptv:player:state-changed',
  PLAYLIST_SYNC_PROGRESS: 'iptv:playlist:sync-progress',
  UPDATE_STATE_CHANGED: 'iptv:update:state-changed',
  GATEWAY_STATE_CHANGED: 'iptv:gateway:state-changed',
  // Overlay HUD (PLAYER-OVERLAY-FE): comando da janela Overlay para a
  // principal, publicação do estado de view e consulta inicial.
  PLAYER_OVERLAY_COMMAND: 'iptv:player:overlay-command',
  PLAYER_VIEW_STATE: 'iptv:player:view-state',
  PLAYER_GET_VIEW_STATE: 'iptv:player:get-view-state',
} as const;

/** Comando que a janela Overlay envia à janela principal (PLAYER-OVERLAY-FE). */
export type OverlayCommand = 'toggle-theater' | 'toggle-fullscreen' | 'exit-fullscreen';

/** Estado de view do player publicado pela janela principal para a Overlay. */
export interface PlayerViewState {
  theater: boolean;
  fullscreen: boolean;
}

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export type SeekMode = 'absolute' | 'relative';

export interface IptvBridgeApi {
  playlists: {
    listSources(): Promise<PlaylistSource[]>;
    addSource(input: CreatePlaylistSourceInput): Promise<PlaylistSource>;
    updateSource(sourceId: string, patch: UpdatePlaylistSourceInput): Promise<PlaylistSource>;
    removeSource(sourceId: string): Promise<void>;
    syncSource(sourceId: string): Promise<SyncPlaylistResult>;
    pickLocalFile(): Promise<string | null>;
    /**
     * Inscreve-se para receber o progresso do sync de playlists
     * (`PLAYLIST_SYNC_PROGRESS`): fases `download`/`parse`/`persist` com bytes
     * recebidos/totais e contagem de itens parseados ao vivo. Opcional —
     * preloads antigos podem não expor; o renderer degrada graciosamente.
     * Retorna a função que cancela a inscrição.
     */
    onSyncProgress?(listener: (progress: PlaylistSyncProgress) => void): () => void;
  };
  catalog: {
    query(query: CatalogQuery): Promise<CatalogPage>;
    listGroups(category?: MediaCategory, sourceId?: string): Promise<GroupSummary[]>;
    toggleFavorite(itemId: string): Promise<{ itemId: string; isFavorite: boolean }>;
  };
  player: {
    getDiagnostics(): Promise<EngineDiagnostics>;
    /**
     * Define o caminho customizado do binário `mpv`.
     * Passar `null` limpa o override do usuário e reexecuta a descoberta automática.
     */
    setBinaryPath(binaryPath: string | null): Promise<EngineDiagnostics>;
    pickBinaryPath(): Promise<string | null>;
    /**
     * Valida `streamUrl` (allowlist de segurança) e `headers` e resolve ao
     * entrar no estado `'loading'`, sem aguardar buffering. Falhas assíncronas
     * de reprodução são notificadas via `PLAYER_STATE_CHANGED` com `status: 'error'`.
     */
    play(request: PlayMediaRequest): Promise<void>;
    pause(): Promise<void>;
    resume(): Promise<void>;
    /**
     * Interrompe a reprodução e retorna ao estado `'idle'`, zerando
     * `currentItemId`, `currentTitle`, `positionSec`, `durationSec`, `tracks`
     * e `errorMessage`.
     */
    stop(): Promise<void>;
    /**
     * Executa seek na reprodução atual. O `mode` padrão é `'absolute'`.
     * Funciona como no-op seguro quando `!seekable`.
     */
    seek(positionSec: number, mode?: SeekMode): Promise<void>;
    /** Ajusta o volume; o backend aplica clamp para o intervalo `0..100`. */
    setVolume(volume: number): Promise<void>;
    setMuted(muted: boolean): Promise<void>;
    /**
     * Seleciona uma faixa de áudio ou legenda; passar `trackId: null` desativa
     * a faixa correspondente.
     */
    selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void>;
    /**
     * Atualiza os bounds da viewport do player. Sempre aceito (inclusive nos
     * estados `'idle'` e `'missing_binary'`), persistindo os últimos bounds
     * válidos. Validação: `width`/`height` devem ser finitos e `>= 0`; `x`/`y`
     * aceitam qualquer valor finito (negativos são legítimos quando o painel
     * está rolado e o container fica acima do topo da área de conteúdo).
     */
    setViewport(bounds: PlayerViewportBounds): Promise<void>;
    getState(): Promise<PlayerState>;
    /**
     * Inscreve-se para receber snapshots completos de `PlayerState`
     * (`PLAYER_STATE_CHANGED`). Atualizações de `positionSec` sofrem throttle,
     * enquanto mudanças em `status`, `tracks`, `volume` e erro são emitidas
     * imediatamente.
     */
    onStateChanged(listener: (state: PlayerState) => void): () => void;
    /**
     * Envia um comando da janela Overlay para a janela principal
     * (`PLAYER_OVERLAY_COMMAND`): teatro, tela cheia ou sair da tela cheia.
     * Opcional — preloads antigos podem não expor; a Overlay degrada sem ele.
     */
    sendOverlayCommand?(command: OverlayCommand): Promise<void>;
    /**
     * Publica o estado de view (teatro/tela cheia) da janela principal para a
     * Overlay (`PLAYER_VIEW_STATE`). Opcional — sem ele a Overlay assume o
     * estado padrão (teatro/tela cheia falsos).
     */
    setViewState?(state: PlayerViewState): Promise<void>;
    /** Lê o estado de view atual (a Overlay consulta ao montar). */
    getViewState?(): Promise<PlayerViewState>;
    /**
     * Inscreve-se para mudanças do estado de view publicadas pela janela
     * principal (`PLAYER_VIEW_STATE`); retorna a função de remoção.
     */
    onViewStateChange?(listener: (state: PlayerViewState) => void): () => void;
    /**
     * Inscreve-se para comandos de view enviados pela Overlay
     * (`PLAYER_OVERLAY_COMMAND`); retorna a função de remoção.
     */
    onOverlayCommand?(listener: (command: OverlayCommand) => void): () => void;
  };
  update: {
    /** Checa novas versões na GitHub Release. */
    check(): Promise<UpdateCheckResult>;
    getState(): Promise<UpdateCheckResult>;
    /**
     * Somente NSIS: baixa a atualização (se necessário) e instala ao
     * reiniciar (`quitAndInstall`). No-op no Portable (use `openReleasePage`).
     */
    install(): Promise<void>;
    /** Abre a Release mais recente no navegador padrão (allowlist GitHub). */
    openReleasePage(): Promise<void>;
    /**
     * Inscreve-se para receber mudanças do estado de atualização; retorna a
     * função de remoção da inscrição.
     */
    onStateChanged(listener: (event: UpdateStateChangedEvent) => void): () => void;
  };
  /**
   * Gateway/BFF local (ADR-004 §2): opt-in "Compartilhar biblioteca na rede
   * local". Desligado por padrão; o token é exibido mascarado nas
   * Configurações e nunca vai para logs.
   */
  gateway: {
    getStatus(): Promise<GatewayStatus>;
    /** Liga/desliga o gateway; ao ligar gera o token se ainda não existe. */
    setEnabled(enabled: boolean): Promise<GatewayStatus>;
    /** Define a porta (1–65535); reinicia o servidor se estiver ligado. */
    setPort(port: number): Promise<GatewayStatus>;
    /** Gera um novo token Bearer (rotaciona o anterior); reinicia se ligado. */
    rotateToken(): Promise<GatewayStatus>;
    /**
     * Inscreve-se para receber mudanças do estado do gateway; retorna a
     * função de remoção da inscrição.
     */
    onStateChanged?(listener: (status: GatewayStatus) => void): () => void;
  };
}
