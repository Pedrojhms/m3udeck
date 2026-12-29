import type {
  CreatePlaylistSourceInput,
  PlaylistSource,
  SyncPlaylistResult,
  UpdatePlaylistSourceInput,
} from '@m3udeck/contracts';
import { newSourceId } from './ids.js';
import { Store } from './store.js';
import { SyncService, type SyncOptions } from './sync.js';

function validateLocation(input: CreatePlaylistSourceInput): void {
  const location = input.location.trim();
  if (input.kind === 'url') {
    let url: URL;
    try {
      url = new URL(location);
    } catch {
      throw new Error(`URL inválida: ${location}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Playlist remota deve ser HTTP/HTTPS: ${location}`);
    }
  } else {
    const isAbsolute =
      (/^[A-Za-z]:[\\/]/.test(location) ||
        location.startsWith('\\\\') ||
        location.startsWith('/'));
    if (!isAbsolute) {
      throw new Error(`Arquivo local deve ser um caminho absoluto: ${location}`);
    }
  }
}

/**
 * Diálogos de playlist — injeção de dependência exigida pelo ADR-004 §1: o
 * Core nunca importa `electron`; o Desktop injeta a implementação nativa
 * (`electron.dialog`), testes e o futuro modo headless injetam stubs.
 */
export interface PlaylistDialogs {
  pickLocalFile(): Promise<string | null>;
}

/**
 * CRUD completo de fontes de playlist + sincronização manual.
 * Nenhuma URL hardcoded obrigatória (ADR-002).
 */
export class PlaylistService {
  constructor(
    private readonly store: Store,
    private readonly sync: SyncService,
    private readonly dialogs?: PlaylistDialogs,
  ) {}

  listSources(): PlaylistSource[] {
    return this.store.loadSources();
  }

  addSource(input: CreatePlaylistSourceInput): PlaylistSource {
    if (input.name.trim().length === 0) {
      throw new Error('Nome da fonte não pode ser vazio');
    }
    validateLocation(input);
    const source: PlaylistSource = {
      id: newSourceId(),
      name: input.name.trim(),
      kind: input.kind,
      location: input.location.trim(),
      categoryHint: input.categoryHint ?? 'auto',
      enabled: true,
      autoRefresh: input.autoRefresh ?? false,
      lastSyncedAt: null,
      itemCount: 0,
      lastError: null,
    };
    const sources = this.store.loadSources();
    sources.push(source);
    this.store.saveSources(sources);
    return source;
  }

  updateSource(sourceId: string, patch: UpdatePlaylistSourceInput): PlaylistSource {
    const sources = this.store.loadSources();
    const index = sources.findIndex((s) => s.id === sourceId);
    if (index < 0) throw new Error(`Fonte não encontrada: ${sourceId}`);
    const source = sources[index]!;
    if (patch.name !== undefined) {
      if (patch.name.trim().length === 0) throw new Error('Nome da fonte não pode ser vazio');
      source.name = patch.name.trim();
    }
    if (patch.categoryHint !== undefined) source.categoryHint = patch.categoryHint;
    if (patch.enabled !== undefined) source.enabled = patch.enabled;
    if (patch.autoRefresh !== undefined) source.autoRefresh = patch.autoRefresh;
    sources[index] = source;
    this.store.saveSources(sources);
    return source;
  }

  removeSource(sourceId: string): void {
    const sources = this.store.loadSources();
    const next = sources.filter((s) => s.id !== sourceId);
    if (next.length === sources.length) throw new Error(`Fonte não encontrada: ${sourceId}`);
    this.store.saveSources(next);
    this.store.removeItemsForSource(sourceId);
  }

  async syncSource(sourceId: string, options: SyncOptions = {}): Promise<SyncPlaylistResult> {
    const sources = this.store.loadSources();
    const source = sources.find((s) => s.id === sourceId);
    if (source === undefined) throw new Error(`Fonte não encontrada: ${sourceId}`);
    return this.sync.syncSource(source, options);
  }

  /**
   * Abre o seletor nativo de arquivo — a implementação vem injetada pelo
   * Desktop (ADR-004 §1); sem injeção o serviço lança erro explícito.
   */
  async pickLocalFile(): Promise<string | null> {
    if (this.dialogs === undefined) {
      throw new Error('PlaylistService sem PlaylistDialogs injetados (ADR-004 §1)');
    }
    return this.dialogs.pickLocalFile();
  }
}