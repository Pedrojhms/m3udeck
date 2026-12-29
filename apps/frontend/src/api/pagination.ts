import type { CatalogQuery, IptvBridgeApi, MediaItem } from '@m3udeck/contracts';

const PAGE_LIMIT = 500;

/**
 * Acumula todas as páginas de `catalog.query` (o contrato pagina em lotes)
 * para que a lista virtualizada possa renderizar 10.000+ itens sem travar.
 */
export async function loadAllItems(bridge: IptvBridgeApi, query: CatalogQuery): Promise<MediaItem[]> {
  const all: MediaItem[] = [];
  let offset = 0;
  for (let guard = 0; guard < 2000; guard += 1) {
    const page = await bridge.catalog.query({ ...query, offset, limit: PAGE_LIMIT });
    all.push(...page.items);
    if (page.items.length === 0) break;
    offset += page.items.length;
    if (offset >= page.total) break;
  }
  return all;
}