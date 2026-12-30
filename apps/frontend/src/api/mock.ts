import type {
  CatalogPage,
  CatalogQuery,
  CreatePlaylistSourceInput,
  EngineDiagnostics,
  GatewayStatus,
  GroupSummary,
  MediaCategory,
  MediaItem,
  OverlayCommand,
  PlayMediaRequest,
  PlayerState,
  PlayerViewState,
  PlayerViewportBounds,
  PlaylistSource,
  SeekMode,
  SyncPlaylistResult,
  UpdateCheckResult,
  UpdateMode,
  UpdateStateChangedEvent,
  UpdatePlaylistSourceInput,
} from '@m3udeck/contracts';
import {
  DEMO_LOCAL_SOURCE_ID,
  DEMO_SOURCE_ID,
  generateDemoItems,
  makeDemoSources,
  type MockOptions,
} from './mockData.js';
import type { IptvBridgeApiWithProgress, PlaylistSyncProgress } from './progress.js';

export type { MockOptions };

const DEFAULT_ITEM_COUNT = 320;
const PAGE_LIMIT_CLAMP = 500;
/** Tamanho simulado do download remoto do mock (fase 'download' do progresso). */
const MOCK_DOWNLOAD_TOTAL_BYTES = 24_000_000;

/**
 * Resultado de checagem de atualização do mock (M4): dirigido pelas opções
 * `updateAvailable`/`updateVersion`/`updateNotes`/`updateMode`/`updateError`;
 * o padrão continua `'not-available'`.
 */
function makeMockUpdateResult(options: {
  updateAvailable: boolean;
  updateVersion: string;
  updateNotes: string;
  updateMode: UpdateMode;
  updateError?: string;
}): UpdateCheckResult {
  const { updateAvailable, updateVersion, updateNotes, updateMode, updateError } = options;
  const checkedAt = new Date().toISOString();
  if (updateError != null) {
    return {
      mode: updateMode,
      status: 'error',
      currentVersion: '0.1.0',
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      releaseNotes: null,
      assetName: null,
      checkedAt,
      error: updateError,
    };
  }
  return {
    mode: updateMode,
    status: updateAvailable ? 'available' : 'not-available',
    currentVersion: '0.1.0',
    latestVersion: updateAvailable ? updateVersion : '0.1.0',
    updateAvailable,
    releaseUrl: updateAvailable
      ? `https://github.com/Pedrojhms/m3udeck/releases/tag/v${updateVersion}`
      : null,
    releaseNotes: updateAvailable ? updateNotes : null,
    assetName: updateAvailable ? `M3UDeck-Setup-${updateVersion}.exe` : null,
    checkedAt,
    error: null,
  };
}

function clampLimit(limit: number | undefined): number {
  if (limit == null || !Number.isFinite(limit) || limit <= 0) return 100;
  return Math.min(Math.floor(limit), PAGE_LIMIT_CLAMP);
}

/** Token Bearer mock de 64 chars hex (espelha `randomBytes(32).hex` do backend). */
function makeMockToken(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function matchesSearch(item: MediaItem, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return (
    item.title.toLowerCase().includes(needle) ||
    item.groupTitle.toLowerCase().includes(needle) ||
    (item.seriesMeta?.seriesName.toLowerCase().includes(needle) ?? false)
  );
}

/**
 * Mock tipado completo de `IptvBridgeApi`, usado quando o renderer roda isolado
 * (navegador/Vite) sem o preload do Electron. Gera dados realistas de Canais,
 * Filmes e Séries e suporta catálogos de 10.000+ itens via `itemCount`.
 */
export function createMockBridge(options: MockOptions = {}): IptvBridgeApiWithProgress {
  const itemCount = options.itemCount ?? DEFAULT_ITEM_COUNT;
  const onlyCategory = options.onlyCategory;
  const groupCount = options.groupCount;
  let failSyncWith = options.failSyncWith;
  const syncProgressDelayMs = options.syncProgressDelayMs ?? 0;
  const initialEngineAvailable = options.engineAvailable ?? true;
  const defaultBinaryPath = options.binaryPath ?? 'C:\\Tools\\mpv\\mpv.exe';
  let engineAvailable = initialEngineAvailable;
  let binaryPath = engineAvailable ? defaultBinaryPath : null;
  // true quando o usuário definiu um override via setBinaryPath (origem 'configured').
  let userConfigured = false;
  // Opção do mock: o caminho informado pelo usuário não é um mpv válido.
  const invalidBinary = options.invalidBinary ?? false;
  let binaryInvalid = false;
  const pickFilePath = options.pickFilePath ?? 'C:\\Users\\demo\\Downloads\\nova-playlist.m3u8';
  const pickBinary = options.pickBinaryPathValue ?? 'C:\\Tools\\mpv\\mpv.exe';
  const durationSec = options.durationSec === undefined ? 3600 : options.durationSec;
  const bufferedAheadSec = options.bufferedAheadSec ?? null;
  const playLoadingMs = options.playLoadingMs ?? 0;
  let failPlayWith = options.failPlayWith;
  const viewportListener = options.viewportListener;

  // Opções de atualização (M4): dirigem o banner do renderer nos testes.
  const updateAvailable = options.updateAvailable ?? false;
  const updateVersion = options.updateVersion ?? '0.2.0';
  const updateNotes = options.updateNotes ?? 'Correções e melhorias gerais.';
  const updateMode = options.updateMode ?? 'nsis';
  const updateError = options.updateError;
  const updateInstallError = options.updateInstallError;
  const updateOptions = { updateAvailable, updateVersion, updateNotes, updateMode, updateError };
  const updateListeners = new Set<(event: UpdateStateChangedEvent) => void>();
  // Gateway mock (contrato M6): espelha o `GatewayHost` real — off por
  // padrão, token 64-hex gerado no primeiro enable, URL LAN derivada do IP,
  // erro de bind estático via opção. Com `error` definido o servidor nunca
  // sobe: `running` fica false mesmo com `enabled` true (espelho de
  // `running: this.server !== null` em gateway-host.ts). Mutável para
  // setEnabled/setPort/rotateToken terem efeito e emitirem `onStateChanged`.
  const gatewayOptions = options.gateway ?? {};
  const gatewayIp = gatewayOptions.ip === undefined ? '192.168.0.25' : gatewayOptions.ip;
  const mockGatewayStatus: GatewayStatus = {
    enabled: gatewayOptions.enabled ?? false,
    running: (gatewayOptions.enabled ?? false) && gatewayOptions.error == null,
    port: gatewayOptions.port ?? 8787,
    host: '0.0.0.0',
    token: gatewayOptions.token ?? (gatewayOptions.enabled ? makeMockToken() : ''),
    url: gatewayIp === null ? null : `http://${gatewayIp}:${gatewayOptions.port ?? 8787}`,
    error: gatewayOptions.error ?? null,
  };
  const gatewayListeners = new Set<(status: GatewayStatus) => void>();

  function emitGateway(): void {
    const snapshot = { ...mockGatewayStatus };
    for (const listener of gatewayListeners) listener(snapshot);
  }

  function refreshGatewayUrl(): void {
    mockGatewayStatus.url =
      gatewayIp === null ? null : `http://${gatewayIp}:${mockGatewayStatus.port}`;
  }

  function emitUpdate(event: UpdateStateChangedEvent): void {
    for (const listener of updateListeners) listener(event);
  }

  const sources: PlaylistSource[] = makeDemoSources();
  const items: MediaItem[] = generateDemoItems(DEMO_SOURCE_ID, itemCount, onlyCategory, groupCount);
  sources[0]!.itemCount = items.length;
  // Mantém o catálogo ordenado por título: `filter` preserva a ordem, então as
  // páginas de `catalog.query` dispensam re-ordenação (crucial em 300k itens).
  items.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));

  let nextSourceNumber = 1;
  const listeners = new Set<(state: PlayerState) => void>();
  // PLAYER-OVERLAY-FE: estado de view + listeners de comando/estado (mock da
  // janela Overlay).
  let mockViewState: PlayerViewState = { theater: false, fullscreen: false };
  const viewStateListeners = new Set<(state: PlayerViewState) => void>();
  const overlayCommandListeners = new Set<(command: OverlayCommand) => void>();
  const progressListeners = new Set<(progress: PlaylistSyncProgress) => void>();

  function emitProgress(progress: PlaylistSyncProgress): void {
    for (const listener of progressListeners) listener(progress);
  }

  /** Pausa entre fases do progresso do mock (0 ms por padrão). */
  function tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, syncProgressDelayMs));
  }
  // Contador monotônico de snapshots (contrato M2: `revision`).
  let revision = 0;

  const playerState: PlayerState = {
    status: engineAvailable ? 'idle' : 'missing_binary',
    currentItemId: null,
    currentTitle: null,
    positionSec: 0,
    durationSec: null,
    seekable: false,
    revision: 0,
    volume: 80,
    muted: false,
    tracks: [],
    errorMessage: null,
    engineBinaryPath: binaryPath,
  };

  function snapshotState(): PlayerState {
    return { ...playerState, tracks: [...playerState.tracks], revision };
  }

  function emitState(): void {
    revision += 1;
    const snapshot = snapshotState();
    for (const listener of listeners) listener(snapshot);
  }

  function diagnostics(): EngineDiagnostics {
    const available = engineAvailable && binaryPath != null;
    const status: NonNullable<EngineDiagnostics['status']> = available
      ? 'ready'
      : binaryInvalid
        ? 'invalid_binary'
        : 'missing_binary';
    return {
      available,
      status,
      source: !available && !binaryInvalid ? 'none' : userConfigured ? 'configured' : 'bundled',
      configuredPath: userConfigured ? binaryPath : null,
      binaryPath,
      version: available ? 'mpv 0.39.0' : null,
      errorMessage: available
        ? null
        : binaryInvalid
          ? 'O binário informado não é um executável mpv válido.'
          : 'Binário mpv.exe não encontrado. Escolha o caminho do executável.',
    };
  }

  function findSource(id: string): PlaylistSource {
    const source = sources.find((candidate) => candidate.id === id);
    if (!source) throw new Error(`Fonte não encontrada: ${id}`);
    return source;
  }

  function enabledSourceIdSet(): Set<string> {
    return new Set(sources.filter((source) => source.enabled).map((source) => source.id));
  }

  function regenerateForSource(sourceId: string, count: number, hint: string): MediaItem[] {
    const category: MediaCategory | undefined =
      hint === 'live' || hint === 'movie' || hint === 'series' ? hint : undefined;
    return generateDemoItems(sourceId, count, category, groupCount);
  }

  return {
    playlists: {
      async listSources(): Promise<PlaylistSource[]> {
        return sources.map((source) => ({ ...source }));
      },

      async addSource(input: CreatePlaylistSourceInput): Promise<PlaylistSource> {
        const source: PlaylistSource = {
          id: `src-user-${nextSourceNumber}`,
          name: input.name,
          kind: input.kind,
          location: input.location,
          categoryHint: input.categoryHint ?? 'auto',
          enabled: true,
          autoRefresh: input.autoRefresh ?? false,
          lastSyncedAt: null,
          itemCount: 0,
          lastError: null,
        };
        nextSourceNumber += 1;
        sources.push(source);
        return { ...source };
      },

      async updateSource(sourceId: string, patch: UpdatePlaylistSourceInput): Promise<PlaylistSource> {
        const source = findSource(sourceId);
        if (patch.name != null) source.name = patch.name;
        if (patch.categoryHint != null) source.categoryHint = patch.categoryHint;
        if (patch.enabled != null) source.enabled = patch.enabled;
        if (patch.autoRefresh != null) source.autoRefresh = patch.autoRefresh;
        return { ...source };
      },

      async removeSource(sourceId: string): Promise<void> {
        const index = sources.findIndex((candidate) => candidate.id === sourceId);
        if (index >= 0) sources.splice(index, 1);
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]!.sourceId === sourceId) items.splice(i, 1);
        }
      },

      async syncSource(sourceId: string): Promise<SyncPlaylistResult> {
        const source = findSource(sourceId);
        const started = Date.now();
        if (failSyncWith != null) {
          // Falha única (consumida): simula download grande que quebra no meio
          // — a fonte recebe `lastError` e o re-sync seguinte funciona.
          const message = failSyncWith;
          failSyncWith = undefined;
          emitProgress({ sourceId, phase: 'download', receivedBytes: 0, totalBytes: MOCK_DOWNLOAD_TOTAL_BYTES });
          await tick();
          source.lastError = message;
          throw new Error(message);
        }
        const count = source.id === DEMO_SOURCE_ID ? itemCount : 24;
        if (source.kind === 'url') {
          // Progresso de download em escala: chunks com percentual crescente.
          emitProgress({ sourceId, phase: 'download', receivedBytes: 0, totalBytes: MOCK_DOWNLOAD_TOTAL_BYTES });
          for (const fraction of [0.35, 0.7, 1]) {
            await tick();
            emitProgress({
              sourceId,
              phase: 'download',
              receivedBytes: Math.round(MOCK_DOWNLOAD_TOTAL_BYTES * fraction),
              totalBytes: MOCK_DOWNLOAD_TOTAL_BYTES,
            });
          }
        }
        await tick();
        emitProgress({ sourceId, phase: 'parse', parsedCount: Math.floor(count / 2) });
        await tick();
        emitProgress({ sourceId, phase: 'parse', parsedCount: count });
        emitProgress({ sourceId, phase: 'persist', parsedCount: count });
        const regenerated = regenerateForSource(source.id, count, source.categoryHint);
        // Preserva favoritos entre re-syncs pelo ID determinístico.
        const favorites = new Set(items.filter((item) => item.isFavorite).map((item) => item.id));
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]!.sourceId === source.id) items.splice(i, 1);
        }
        for (const item of regenerated) {
          if (favorites.has(item.id)) item.isFavorite = true;
          items.push(item);
        }
        items.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
        source.lastSyncedAt = new Date().toISOString();
        source.itemCount = regenerated.length;
        source.lastError = null;
        return {
          source: { ...source },
          parsedCount: regenerated.length,
          warningsCount: regenerated.length % 3,
          durationMs: Date.now() - started + 42,
        };
      },

      onSyncProgress(listener: (progress: PlaylistSyncProgress) => void): () => void {
        progressListeners.add(listener);
        return () => progressListeners.delete(listener);
      },

      async pickLocalFile(): Promise<string | null> {
        return pickFilePath;
      },
    },

    catalog: {
      async query(query: CatalogQuery): Promise<CatalogPage> {
        const limit = clampLimit(query.limit);
        const offset = Math.max(0, query.offset ?? 0);
        const enabledSourceIds = enabledSourceIdSet();
        let filtered = items.filter((item) => enabledSourceIds.has(item.sourceId));
        if (query.category) filtered = filtered.filter((item) => item.category === query.category);
        if (query.sourceId) filtered = filtered.filter((item) => item.sourceId === query.sourceId);
        if (query.groupTitle) {
          filtered = filtered.filter((item) => item.groupTitle === query.groupTitle);
        }
        if (query.search) filtered = filtered.filter((item) => matchesSearch(item, query.search!));
        if (query.favoritesOnly) filtered = filtered.filter((item) => item.isFavorite);
        if (query.recentOnly) {
          filtered = filtered
            .filter((item) => item.lastWatchedAt != null)
            .sort((a, b) => (b.lastWatchedAt ?? '').localeCompare(a.lastWatchedAt ?? ''));
        }
        // Sem `recentOnly` o array é mantido ordenado por título na geração e a
        // cada re-sync; `filter` preserva a ordem, dispensando re-ordenação
        // (cada página de um catálogo de 300k itens sai sem sort).
        const page = filtered.slice(offset, offset + limit);
        return { items: page.map((item) => ({ ...item })), total: filtered.length, offset, limit };
      },

      async listGroups(category?: MediaCategory, sourceId?: string): Promise<GroupSummary[]> {
        const enabledSourceIds = enabledSourceIdSet();
        const counts = new Map<string, { category: MediaCategory; count: number }>();
        for (const item of items) {
          if (!enabledSourceIds.has(item.sourceId)) continue;
          if (category && item.category !== category) continue;
          if (sourceId && item.sourceId !== sourceId) continue;
          const key = `${item.category}\u0000${item.groupTitle}`;
          const existing = counts.get(key);
          if (existing) existing.count += 1;
          else counts.set(key, { category: item.category, count: 1 });
        }
        return [...counts.entries()]
          .map(([key, value]) => {
            const name = key.split('\u0000')[1] ?? '';
            return { name, category: value.category, count: value.count };
          })
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
      },

      async toggleFavorite(itemId: string): Promise<{ itemId: string; isFavorite: boolean }> {
        const item = items.find((candidate) => candidate.id === itemId);
        if (!item) throw new Error(`Item não encontrado: ${itemId}`);
        item.isFavorite = !item.isFavorite;
        return { itemId, isFavorite: item.isFavorite };
      },
    },

    player: {
      async getDiagnostics(): Promise<EngineDiagnostics> {
        return diagnostics();
      },

      async setBinaryPath(path: string | null): Promise<EngineDiagnostics> {
        if (path == null) {
          // Limpa o override do usuário e reexecuta a descoberta automática.
          userConfigured = false;
          binaryInvalid = false;
          engineAvailable = initialEngineAvailable;
          binaryPath = engineAvailable ? defaultBinaryPath : null;
        } else {
          userConfigured = true;
          binaryPath = path;
          // O motor verifica o caminho informado: com a opção do mock, o
          // binário existe mas não é um mpv válido (status 'invalid_binary').
          binaryInvalid = invalidBinary;
          engineAvailable = !invalidBinary;
        }
        playerState.engineBinaryPath = binaryPath;
        if (engineAvailable && playerState.status === 'missing_binary') playerState.status = 'idle';
        emitState();
        return diagnostics();
      },

      async pickBinaryPath(): Promise<string | null> {
        return pickBinary;
      },

      async play(request: PlayMediaRequest): Promise<void> {
        if (failPlayWith != null) {
          const message = failPlayWith;
          failPlayWith = undefined; // falha única: a nova tentativa (retry) funciona.
          playerState.errorMessage = message;
          playerState.status = 'error';
          emitState();
          return;
        }
        playerState.currentItemId = request.itemId;
        playerState.currentTitle = request.title;
        playerState.positionSec = request.startPositionSec ?? 0;
        playerState.durationSec = durationSec;
        playerState.bufferedAheadSec = bufferedAheadSec;
        playerState.seekable = durationSec != null && durationSec > 0;
        playerState.errorMessage = null;
        playerState.status = engineAvailable && binaryPath != null ? 'loading' : 'missing_binary';
        playerState.tracks = [
          { id: 1, type: 'audio', title: 'Áudio original', lang: 'por', selected: true, isDefault: true },
          { id: 2, type: 'sub', title: 'Legendas', lang: 'por', selected: false },
        ];
        emitState();
        if (playerState.status === 'loading') {
          const itemId = request.itemId;
          setTimeout(() => {
            // Só avança se o mesmo item ainda estiver carregando (stop/replay no meio cancela).
            if (playerState.currentItemId === itemId && playerState.status === 'loading') {
              playerState.status = 'playing';
              emitState();
            }
          }, playLoadingMs);
        }
      },

      async pause(): Promise<void> {
        if (playerState.status === 'playing') {
          playerState.status = 'paused';
          emitState();
        }
      },

      async resume(): Promise<void> {
        if (playerState.status === 'paused') {
          playerState.status = 'playing';
          emitState();
        }
      },

      async stop(): Promise<void> {
        playerState.status = 'idle';
        playerState.currentItemId = null;
        playerState.currentTitle = null;
        playerState.positionSec = 0;
        playerState.durationSec = null;
        playerState.bufferedAheadSec = null;
        playerState.seekable = false;
        playerState.errorMessage = null;
        playerState.tracks = [];
        emitState();
      },

      async seek(positionSec: number, mode: SeekMode = 'absolute'): Promise<void> {
        // No-op seguro quando a mídia não suporta seek (contrato M2).
        if (playerState.seekable === false) return;
        const base = mode === 'relative' ? playerState.positionSec : 0;
        playerState.positionSec = Math.max(0, base + positionSec);
        emitState();
      },

      async setVolume(volume: number): Promise<void> {
        playerState.volume = Math.min(100, Math.max(0, Math.round(volume)));
        emitState();
      },

      async setMuted(muted: boolean): Promise<void> {
        playerState.muted = muted;
        emitState();
      },

      async selectTrack(type: 'audio' | 'sub', trackId: number | null): Promise<void> {
        for (const track of playerState.tracks) {
          if (track.type === type) track.selected = track.id === trackId;
        }
        emitState();
      },

      async setViewport(bounds: PlayerViewportBounds): Promise<void> {
        // Sempre aceito (o motor persiste os últimos bounds válidos); rejeita
        // apenas valores não finitos ou negativos, espelhando o contrato M2.
        const values = [bounds.x, bounds.y, bounds.width, bounds.height];
        if (values.some((value) => !Number.isFinite(value) || value < 0)) {
          throw new Error('Bounds inválidas: valores não finitos ou negativos.');
        }
        // Registra a última bounds medida pelo renderer para asserções de teste.
        viewportListener?.(bounds);
      },

      async getState(): Promise<PlayerState> {
        return snapshotState();
      },

      onStateChanged(listener: (state: PlayerState) => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },

      // PLAYER-OVERLAY-FE: canal de comando entre janelas + estado de view.
      // O mock guarda o estado de view localmente e emite aos inscritos de
      // onViewStateChange/onOverlayCommand (a janela Overlay nos testes).
      async sendOverlayCommand(command: OverlayCommand): Promise<void> {
        for (const listener of overlayCommandListeners) listener(command);
      },
      async setViewState(state: PlayerViewState): Promise<void> {
        mockViewState = { theater: state.theater, fullscreen: state.fullscreen };
        for (const listener of viewStateListeners) listener({ ...mockViewState });
      },
      async getViewState(): Promise<PlayerViewState> {
        return { ...mockViewState };
      },
      onViewStateChange(listener: (state: PlayerViewState) => void): () => void {
        viewStateListeners.add(listener);
        return () => viewStateListeners.delete(listener);
      },
      onOverlayCommand(listener: (command: OverlayCommand) => void): () => void {
        overlayCommandListeners.add(listener);
        return () => overlayCommandListeners.delete(listener);
      },
    },
    update: {
      // Stub dirigido por MockOptions (contrato M4): simula o ciclo de
      // atualização — checagem, download com progresso (NSIS) e instalação.
      async check(): Promise<UpdateCheckResult> {
        return makeMockUpdateResult(updateOptions);
      },
      async getState(): Promise<UpdateCheckResult> {
        return makeMockUpdateResult(updateOptions);
      },
      async install(): Promise<void> {
        if (!updateAvailable || updateMode !== 'nsis') return;
        if (updateInstallError != null) {
          // Falha de auto-update: status 'error' com o motivo em result.error.
          emitUpdate({
            status: 'error',
            progressPercent: null,
            result: { ...makeMockUpdateResult(updateOptions), error: updateInstallError },
          });
          return;
        }
        emitUpdate({ status: 'downloading', progressPercent: 0, result: null });
        for (const percent of [35, 70, 100]) {
          await tick();
          emitUpdate({ status: 'downloading', progressPercent: percent, result: null });
        }
        emitUpdate({ status: 'downloaded', progressPercent: null, result: makeMockUpdateResult(updateOptions) });
      },
      async openReleasePage(): Promise<void> {
        // No-op no mock.
      },
      onStateChanged(listener: (event: UpdateStateChangedEvent) => void): () => void {
        updateListeners.add(listener);
        return () => updateListeners.delete(listener);
      },
    },
    gateway: {
      // Gateway mock (contrato M6): estado mutável espelhando o GatewayHost
      // real — token gerado no primeiro enable, porta validada 1–65535,
      // mudanças emitidas para os inscritos de `onStateChanged`.
      async getStatus(): Promise<GatewayStatus> {
        return { ...mockGatewayStatus };
      },
      async setEnabled(enabled: boolean): Promise<GatewayStatus> {
        mockGatewayStatus.enabled = enabled;
        // Bind falho (error definido): o servidor nunca sobe — espelho do
        // GatewayHost real (running: this.server !== null).
        mockGatewayStatus.running = enabled && mockGatewayStatus.error == null;
        if (enabled && mockGatewayStatus.token === '') {
          mockGatewayStatus.token = makeMockToken();
        }
        emitGateway();
        return { ...mockGatewayStatus };
      },
      async setPort(port: number): Promise<GatewayStatus> {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`Porta inválida: ${port}. Use um inteiro entre 1 e 65535.`);
        }
        mockGatewayStatus.port = port;
        refreshGatewayUrl();
        emitGateway();
        return { ...mockGatewayStatus };
      },
      async rotateToken(): Promise<GatewayStatus> {
        mockGatewayStatus.token = makeMockToken();
        emitGateway();
        return { ...mockGatewayStatus };
      },
      onStateChanged(listener: (status: GatewayStatus) => void): () => void {
        gatewayListeners.add(listener);
        return () => gatewayListeners.delete(listener);
      },
    },
  };
}

export { DEMO_SOURCE_ID, DEMO_LOCAL_SOURCE_ID };
