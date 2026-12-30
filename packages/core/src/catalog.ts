import type {
  CatalogPage,
  CatalogQuery,
  GroupSummary,
} from '@m3udeck/contracts';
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

/**
 * Consultas de catálogo via SQL indexado (SQLite): WHERE/LIMIT/OFFSET e
 * GROUP BY direto no banco, sem materializar o catálogo inteiro em memória.
 * Favoritos e histórico (arquivos pequenos) são carregados uma vez e
 * mesclados na página retornada. Metas: query paginada < 50 ms e
 * listGroups < 200 ms com 300k itens.
 */
export class CatalogService {
  constructor(private readonly store: Store) {}

  private disabledSourceIds(): string[] {
    return this.store
      .loadSources()
      .filter((source) => !source.enabled)
      .map((source) => source.id);
  }

  query(query: CatalogQuery): CatalogPage {
    const limit = clampLimit(query.limit);
    const offset = clampOffset(query.offset);

    const { items, total } = this.store.queryCatalog({
      category: query.category,
      sourceId: query.sourceId,
      groupTitle: query.groupTitle,
      search: query.search,
      excludeSourceIds: this.disabledSourceIds(),
      favoritesOnly: query.favoritesOnly,
      favorites: this.store.loadFavorites(),
      recentOnly: query.recentOnly,
      history: new Map(Object.entries(this.store.loadHistory())),
      limit,
      offset,
    });

    // Ordenação final da página em pt (o ORDER BY do SQLite é determinístico,
    // mas a collation 'pt' da UI é aplicada só nas ≤ limit linhas retornadas).
    if (query.recentOnly !== true) {
      items.sort((a, b) => a.title.localeCompare(b.title, 'pt'));
    }
    return { items, total, offset, limit };
  }

  listGroups(category?: string, sourceId?: string): GroupSummary[] {
    return this.store.listGroupSummaries(category, sourceId, this.disabledSourceIds());
  }

  toggleFavorite(itemId: string): { itemId: string; isFavorite: boolean } {
    const isFavorite = this.store.toggleFavorite(itemId);
    return { itemId, isFavorite };
  }

  /**
   * Define o favorito no estado desejado (idempotente — nitpick #6): o POST
   * do gateway usa este caminho em vez de dois toggles seguidos, que não são
   * idempotentes sob chamada concorrente.
   */
  setFavorite(itemId: string, isFavorite: boolean): { itemId: string; isFavorite: boolean } {
    const result = this.store.setFavorite(itemId, isFavorite);
    return { itemId, isFavorite: result };
  }
}