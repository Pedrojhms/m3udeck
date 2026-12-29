import { useEffect, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { MediaItem } from '@m3udeck/contracts';
import { ItemRow } from './ItemRow.js';

export const ROW_HEIGHT = 64;
/** Dispara o carregamento da próxima página quando faltam N linhas para o fim. */
const LOAD_MORE_AHEAD = 15;

interface CatalogListProps {
  items: MediaItem[];
  selectedId: string | null;
  showSeriesMeta: boolean;
  onSelect: (item: MediaItem) => void;
  onPlay: (item: MediaItem) => void;
  onToggleFavorite: (item: MediaItem) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}

/**
 * Lista virtualizada real (@tanstack/react-virtual): apenas as linhas visíveis
 * (mais overscan) entram na DOM, mesmo com 10.000+ itens carregados.
 *
 * Scroll infinito: ao aproximar do fim da janela acumulada, pede a próxima
 * página via `onLoadMore` — o catálogo nunca materializa o total de uma vez.
 */
export function CatalogList({
  items,
  selectedId,
  showSeriesMeta,
  onSelect,
  onPlay,
  onToggleFavorite,
  hasMore,
  loadingMore,
  onLoadMore,
}: CatalogListProps) {
  const parentRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const lastVisibleIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1]!.index : -1;

  useEffect(() => {
    if (!hasMore || loadingMore) return;
    if (lastVisibleIndex >= items.length - LOAD_MORE_AHEAD) onLoadMore();
  }, [lastVisibleIndex, items.length, hasMore, loadingMore, onLoadMore]);

  return (
    <div className="catalog-scroll" ref={parentRef} data-testid="catalog-scroll" role="list" aria-label="Catálogo">
      <div className="catalog-sizer" style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const item = items[virtualRow.index];
          if (!item) return null;
          return (
            <div
              key={item.id}
              className="catalog-row-wrap"
              data-testid="catalog-row-wrap"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: ROW_HEIGHT,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              <ItemRow
                item={item}
                selected={item.id === selectedId}
                showSeriesMeta={showSeriesMeta}
                onSelect={onSelect}
                onPlay={onPlay}
                onToggleFavorite={onToggleFavorite}
              />
            </div>
          );
        })}
      </div>
      {loadingMore && hasMore ? (
        <div className="catalog-loading-more" data-testid="catalog-loading-more">
          Carregando mais itens…
        </div>
      ) : null}
    </div>
  );
}