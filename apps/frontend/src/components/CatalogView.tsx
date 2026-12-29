import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CatalogQuery, GroupSummary, IptvBridgeApi, MediaItem, PlaylistSource } from '@m3udeck/contracts';
import { loadAllItems } from '../api/pagination.js';
import { useDebouncedValue } from '../hooks/useDebouncedValue.js';
import { CatalogList } from './CatalogList.js';

export type CatalogSection = 'live' | 'movie' | 'series' | 'favorites' | 'recent';

interface CatalogViewProps {
  bridge: IptvBridgeApi;
  section: CatalogSection;
  sources: PlaylistSource[];
  selectedId: string | null;
  onSelect: (item: MediaItem) => void;
}

const SECTION_TITLES: Record<CatalogSection, string> = {
  live: 'Canais ao vivo',
  movie: 'Filmes',
  series: 'Séries',
  favorites: 'Favoritos',
  recent: 'Recentes',
};

function baseQueryFor(section: CatalogSection): CatalogQuery {
  switch (section) {
    case 'live':
      return { category: 'live' };
    case 'movie':
      return { category: 'movie' };
    case 'series':
      return { category: 'series' };
    case 'favorites':
      return { favoritesOnly: true };
    case 'recent':
      return { recentOnly: true };
  }
}

export function CatalogView({ bridge, section, sources, selectedId, onSelect }: CatalogViewProps) {
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput, 250);
  const [groupTitle, setGroupTitle] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [items, setItems] = useState<MediaItem[]>([]);
  const [total, setTotal] = useState(0);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const baseQuery = useMemo(() => baseQueryFor(section), [section]);
  const queryKey = JSON.stringify({ ...baseQuery, search, groupTitle, sourceId });

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setErrorMessage(null);
    const query: CatalogQuery = { ...baseQuery, search, groupTitle: groupTitle || undefined, sourceId: sourceId || undefined };
    loadAllItems(bridge, query)
      .then((all) => {
        if (cancelled) return;
        setItems(all);
        setTotal(all.length);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setErrorMessage(error instanceof Error ? error.message : String(error));
        setStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, queryKey]);

  useEffect(() => {
    let cancelled = false;
    const category = section === 'live' || section === 'movie' || section === 'series' ? section : undefined;
    bridge.catalog
      .listGroups(category, sourceId || undefined)
      .then((result) => {
        if (cancelled) return;
        setGroups(result);
        // Se o grupo selecionado não existe mais na lista (ex.: trocou a fonte), limpa o filtro.
        setGroupTitle((current) => (current && !result.some((group) => group.name === current) ? '' : current));
      })
      .catch(() => {
        if (!cancelled) setGroups([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, section, sourceId]);

  // Em Favoritos/Recentes (sem categoria fixa) o mesmo grupo pode existir em
  // categorias distintas: agrega por nome para evitar <option> duplicadas.
  const groupOptions = useMemo(() => {
    const categorized = section === 'live' || section === 'movie' || section === 'series';
    if (categorized) {
      return groups.map((group) => ({ name: group.name, count: group.count }));
    }
    const aggregated = new Map<string, number>();
    for (const group of groups) {
      aggregated.set(group.name, (aggregated.get(group.name) ?? 0) + group.count);
    }
    return [...aggregated.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
  }, [groups, section]);

  const toggleFavorite = useCallback(
    async (item: MediaItem) => {
      try {
        const result = await bridge.catalog.toggleFavorite(item.id);
        if (section === 'favorites' && !result.isFavorite) {
          // Na visão Favoritos, desfavoritar remove o item da lista e ajusta a contagem.
          setItems((previous) => previous.filter((candidate) => candidate.id !== item.id));
          setTotal((previous) => Math.max(0, previous - 1));
        } else {
          setItems((previous) =>
            previous.map((candidate) =>
              candidate.id === item.id ? { ...candidate, isFavorite: result.isFavorite } : candidate,
            ),
          );
        }
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
        setStatus('error');
      }
    },
    [bridge, section],
  );

  const showSeriesMeta = section === 'series';

  return (
    <section className="catalog-view" aria-label={SECTION_TITLES[section]}>
      <header className="catalog-header">
        <div className="catalog-heading">
          <h1>{SECTION_TITLES[section]}</h1>
          <span className="catalog-count" data-testid="catalog-count">
            {status === 'ready' ? `${total.toLocaleString('pt-BR')} itens` : '…'}
          </span>
        </div>
        <div className="catalog-filters">
          <input
            type="search"
            className="catalog-search"
            aria-label="Buscar no catálogo"
            placeholder="Buscar no catálogo…"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
          <select
            className="catalog-group-filter"
            aria-label="Filtrar por grupo"
            value={groupTitle}
            onChange={(event) => setGroupTitle(event.target.value)}
          >
            <option value="">Todos os grupos</option>
            {groupOptions.map((group) => (
              <option key={group.name} value={group.name}>
                {group.name} ({group.count})
              </option>
            ))}
          </select>
          <select
            className="catalog-source-filter"
            aria-label="Filtrar por fonte"
            value={sourceId}
            onChange={(event) => setSourceId(event.target.value)}
          >
            <option value="">Todas as fontes</option>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name}
              </option>
            ))}
          </select>
        </div>
      </header>

      {status === 'loading' ? <p className="catalog-status">Carregando catálogo…</p> : null}
      {status === 'error' ? (
        <p className="catalog-status catalog-error" role="alert">
          Erro ao carregar o catálogo: {errorMessage}
        </p>
      ) : null}
      {status === 'ready' && items.length === 0 ? (
        <p className="catalog-status" data-testid="catalog-empty">
          Nenhum item nesta visão. Ajuste a busca ou os filtros.
        </p>
      ) : null}
      {status === 'ready' && items.length > 0 ? (
        <CatalogList
          items={items}
          selectedId={selectedId}
          showSeriesMeta={showSeriesMeta}
          onSelect={onSelect}
          onToggleFavorite={toggleFavorite}
        />
      ) : null}
    </section>
  );
}