import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CatalogQuery,
  GroupSummary,
  IptvBridgeApi,
  MediaCategory,
  MediaItem,
  PlaylistSource,
} from '@m3udeck/contracts';
import { useDebouncedValue } from '../hooks/useDebouncedValue.js';
import { CatalogList } from './CatalogList.js';

export type CatalogSection = 'live' | 'movie' | 'series' | 'favorites' | 'recent';

/** Tamanho da página do contrato `catalog.query` (mesmo limite do backend). */
const PAGE_SIZE = 500;

/** Seções com categoria fixa pela própria aba (o filtro de grupo já é daquela categoria). */
function categorizedSection(section: CatalogSection): MediaCategory | undefined {
  return section === 'live' || section === 'movie' || section === 'series' ? section : undefined;
}

/** Rótulos das categorias para o filtro de Favoritos/Recentes (sem categoria fixa). */
const CATEGORY_OPTIONS: { value: MediaCategory; label: string }[] = [
  { value: 'live', label: 'Canais' },
  { value: 'movie', label: 'Filmes' },
  { value: 'series', label: 'Séries' },
];

interface CatalogViewProps {
  bridge: IptvBridgeApi;
  section: CatalogSection;
  sources: PlaylistSource[];
  selectedId: string | null;
  onSelect: (item: MediaItem) => void;
  /** Reprodução em 1 ação (duplo clique/Enter/▶) repassada às linhas. */
  onPlay: (item: MediaItem) => void;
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

export function CatalogView({ bridge, section, sources, selectedId, onSelect, onPlay }: CatalogViewProps) {
  const [searchInput, setSearchInput] = useState('');
  const search = useDebouncedValue(searchInput, 250);
  const [groupTitle, setGroupTitle] = useState('');
  const [sourceId, setSourceId] = useState('');
  // Favoritos/Recentes não têm categoria fixa: o filtro de categoria é explícito
  // (vazio = todas). Nas demais abas a categoria vem da própria aba.
  const [categoryFilter, setCategoryFilter] = useState<'' | MediaCategory>('');
  const [items, setItems] = useState<MediaItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Token de sequência: toda requisição carrega o token do momento em que foi
  // disparada; respostas de tokens obsoletos (troca de aba/filtro/busca) são
  // descartadas, evitando que requisições antigas sobrescrevam o estado atual.
  const seqRef = useRef(0);

  const isMixedSection = section === 'favorites' || section === 'recent';
  const tabCategory = categorizedSection(section);
  // Categoria efetiva para listar grupos e consultar: na aba categorizada é a
  // própria aba; em Favoritos/Recentes é o filtro explícito (ou todas).
  const effectiveCategory = tabCategory ?? (categoryFilter || undefined);

  const baseQuery = useMemo(() => baseQueryFor(section), [section]);
  const queryKey = JSON.stringify({
    ...baseQuery,
    search,
    groupTitle,
    sourceId,
    category: isMixedSection ? categoryFilter : undefined,
  });
  const currentQuery = useMemo<CatalogQuery>(
    () => ({
      ...baseQuery,
      search,
      groupTitle: groupTitle || undefined,
      sourceId: sourceId || undefined,
      category: isMixedSection ? (categoryFilter || undefined) : baseQuery.category,
    }),
    [baseQuery, search, groupTitle, sourceId, isMixedSection, categoryFilter],
  );

  // Carrega apenas a 1ª página: o contador usa `page.total` desde o início e o
  // scroll infinito (CatalogList → onLoadMore) acumula as páginas seguintes.
  useEffect(() => {
    const seq = (seqRef.current += 1);
    setStatus('loading');
    setErrorMessage(null);
    setLoadingMore(false);
    bridge.catalog
      .query({ ...currentQuery, offset: 0, limit: PAGE_SIZE })
      .then((page) => {
        if (seq !== seqRef.current) return;
        setItems(page.items);
        setTotal(page.total);
        setHasMore(page.offset + page.items.length < page.total);
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (seq !== seqRef.current) return;
        setErrorMessage(error instanceof Error ? error.message : String(error));
        setStatus('error');
      });
  }, [bridge, queryKey]);

  const loadMore = useCallback(() => {
    if (loadingMore || !hasMore) return;
    const seq = seqRef.current;
    setLoadingMore(true);
    bridge.catalog
      .query({ ...currentQuery, offset: items.length, limit: PAGE_SIZE })
      .then((page) => {
        if (seq !== seqRef.current) return;
        setItems((previous) => [...previous, ...page.items]);
        setTotal(page.total);
        setHasMore(page.offset + page.items.length < page.total);
        setLoadingMore(false);
      })
      .catch((error: unknown) => {
        if (seq !== seqRef.current) return;
        setLoadingMore(false);
        setErrorMessage(error instanceof Error ? error.message : String(error));
      });
  }, [bridge, currentQuery, loadingMore, hasMore, items.length]);

  useEffect(() => {
    let cancelled = false;
    bridge.catalog
      .listGroups(effectiveCategory, sourceId || undefined)
      .then((result) => {
        if (cancelled) return;
        setGroups(result);
        // Se o grupo selecionado não existe mais na lista (ex.: trocou a fonte
        // ou a categoria), limpa o filtro.
        setGroupTitle((current) => (current && !result.some((group) => group.name === current) ? '' : current));
      })
      .catch(() => {
        if (!cancelled) setGroups([]);
      });
    return () => {
      cancelled = true;
    };
  }, [bridge, effectiveCategory, sourceId]);

  // Em Favoritos/Recentes (sem categoria fixa) o mesmo grupo pode existir em
  // categorias distintas: agrega por nome para evitar <option> duplicadas.
  const groupOptions = useMemo(() => {
    if (tabCategory !== undefined) {
      return groups.map((group) => ({ name: group.name, count: group.count }));
    }
    const aggregated = new Map<string, number>();
    for (const group of groups) {
      aggregated.set(group.name, (aggregated.get(group.name) ?? 0) + group.count);
    }
    return [...aggregated.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
  }, [groups, tabCategory]);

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
          {isMixedSection ? (
            <select
              className="catalog-category-filter"
              aria-label="Categoria"
              value={categoryFilter}
              onChange={(event) => setCategoryFilter(event.target.value as '' | MediaCategory)}
            >
              <option value="">Todas as categorias</option>
              {CATEGORY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : null}
          <select
            className="catalog-group-filter"
            aria-label="Grupo"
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
      {status === 'ready' && errorMessage ? (
        <p className="catalog-status catalog-error" role="alert">
          Falha ao carregar mais itens: {errorMessage}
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
          onPlay={onPlay}
          onToggleFavorite={toggleFavorite}
          hasMore={hasMore}
          loadingMore={loadingMore}
          onLoadMore={loadMore}
        />
      ) : null}
    </section>
  );
}