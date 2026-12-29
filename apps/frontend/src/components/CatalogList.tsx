import { useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { MediaItem } from '@m3udeck/contracts';
import { ItemRow } from './ItemRow.js';

export const ROW_HEIGHT = 64;

interface CatalogListProps {
  items: MediaItem[];
  selectedId: string | null;
  showSeriesMeta: boolean;
  onSelect: (item: MediaItem) => void;
  onToggleFavorite: (item: MediaItem) => void;
}

/**
 * Lista virtualizada real (@tanstack/react-virtual): apenas as linhas visíveis
 * (mais overscan) entram na DOM, mesmo com 10.000+ itens carregados.
 */
export function CatalogList({ items, selectedId, showSeriesMeta, onSelect, onToggleFavorite }: CatalogListProps) {
  const parentRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
  });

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
                onToggleFavorite={onToggleFavorite}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}