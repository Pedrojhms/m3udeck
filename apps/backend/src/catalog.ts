import type {
  CatalogPage,
  CatalogQuery,
  GroupSummary,
  MediaItem,
} from '@iptv/contracts';
import { Store } from './store.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(limit), MAX_LIMIT);
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset) || offset < 0) return 0;
  return Math.floor(offset);
}

function matchesSearch(item: MediaItem, search: string): boolean {
  const needle = search.toLowerCase();
  return (
    item.title.toLowerCase().includes(needle) ||
    item.groupTitle.toLowerCase().includes(needle) ||
    (item.tvgName !== undefined && item.tvgName.toLowerCase().includes(needle)) ||
    (item.tvgId !== undefined && item.tvgId.toLowerCase().includes(needle))
  );
}

/**
 * Consultas de catálogo com filtros e paginação eficientes para 10.000+ itens.
 * Favoritos e histórico são mesclados a partir do Store (IDs determinísticos).
 */
export class CatalogService {
  constructor(private readonly store: Store) {}

  private loadMergedItems(): MediaItem[] {
    const favorites = this.store.loadFavorites();
    const history = this.store.loadHistory();
    const disabledSourceIds = new Set(
      this.store.loadSources().filter((source) => !source.enabled).map((source) => source.id),
    );
    return this.store
      .loadItems()
      .filter((item) => !disabledSourceIds.has(item.sourceId))
      .map((item) => {
      const merged: MediaItem = { ...item, isFavorite: favorites.has(item.id) };
      const record = history[item.id];
      if (record !== undefined) {
        merged.lastWatchedAt = record.lastWatchedAt;
        if (record.lastPositionSec !== undefined) merged.lastPositionSec = record.lastPositionSec;
      }
      return merged;
    });
  }

  query(query: CatalogQuery): CatalogPage {
    const limit = clampLimit(query.limit);
    const offset = clampOffset(query.offset);

    let items = this.loadMergedItems();

    if (query.category !== undefined) {
      items = items.filter((item) => item.category === query.category);
    }
    if (query.sourceId !== undefined) {
      items = items.filter((item) => item.sourceId === query.sourceId);
    }
    if (query.groupTitle !== undefined) {
      const group = query.groupTitle.toLowerCase();
      items = items.filter(
        (item) =>
          item.groupTitle.toLowerCase() === group ||
          // Rótulo devolvido por listGroups para itens sem grupo.
          (group === '(sem grupo)' && item.groupTitle.length === 0),
      );
    }
    if (query.search !== undefined && query.search.trim().length > 0) {
      items = items.filter((item) => matchesSearch(item, query.search!.trim()));
    }
    if (query.favoritesOnly === true) {
      items = items.filter((item) => item.isFavorite);
    }
    if (query.recentOnly === true) {
      items = items
        .filter((item) => item.lastWatchedAt !== undefined)
        .sort((a, b) => (b.lastWatchedAt! > a.lastWatchedAt! ? 1 : -1));
    } else {
      items = items.sort((a, b) => a.title.localeCompare(b.title, 'pt'));
    }

    const total = items.length;
    const page = items.slice(offset, offset + limit);
    return { items: page, total, offset, limit };
  }

  listGroups(category?: string, sourceId?: string): GroupSummary[] {
    let items = this.loadMergedItems();
    if (category !== undefined) {
      items = items.filter((item) => item.category === category);
    }
    if (sourceId !== undefined) {
      items = items.filter((item) => item.sourceId === sourceId);
    }
    const groups = new Map<string, GroupSummary>();
    for (const item of items) {
      const name = item.groupTitle.length > 0 ? item.groupTitle : '(Sem grupo)';
      const key = `${name}\u0000${item.category}`;
      const existing = groups.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else {
        groups.set(key, { name, category: item.category, count: 1 });
      }
    }
    return [...groups.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt'),
    );
  }

  toggleFavorite(itemId: string): { itemId: string; isFavorite: boolean } {
    const isFavorite = this.store.toggleFavorite(itemId);
    return { itemId, isFavorite };
  }
}