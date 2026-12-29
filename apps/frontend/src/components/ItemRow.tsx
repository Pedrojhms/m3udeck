import type { MediaItem } from '@m3udeck/contracts';

const FALLBACK_LOGO =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" rx="8" fill="#1e2530"/><circle cx="20" cy="20" r="7" fill="none" stroke="#4f8cff" stroke-width="2"/><path d="M8 32 L20 20 L32 32" fill="none" stroke="#4f8cff" stroke-width="2"/></svg>',
  );

interface ItemRowProps {
  item: MediaItem;
  selected: boolean;
  showSeriesMeta: boolean;
  onSelect: (item: MediaItem) => void;
  /** Reprodução em 1 ação: duplo clique na linha, Enter ou botão ▶. */
  onPlay: (item: MediaItem) => void;
  onToggleFavorite: (item: MediaItem) => void;
}

function formatSeasonEpisode(season: number, episode: number): string {
  return `T${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

export function ItemRow({ item, selected, showSeriesMeta, onSelect, onPlay, onToggleFavorite }: ItemRowProps) {
  return (
    <div
      className={`item-row${selected ? ' selected' : ''}`}
      data-testid="catalog-row"
      data-category={item.category}
      data-favorite={item.isFavorite ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={() => onSelect(item)}
      onDoubleClick={(event) => {
        // Duplo clique em qualquer parte da linha reproduz (título, logo,
        // grupo); apenas os botões internos (▶/☆) ficam com o próprio clique.
        if ((event.target as Element).closest('button')) return;
        onPlay(item);
      }}
      onKeyDown={(event) => {
        // Enter/Espaço nos botões internos pertencem ao próprio botão
        // (Enter na ☆ favorita em vez de tocar); a linha só reage ao foco próprio.
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter') {
          // Enter no item selecionado reproduz imediatamente (1 ação).
          event.preventDefault();
          event.stopPropagation();
          onPlay(item);
        } else if (event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          onSelect(item);
        }
      }}
    >
      {item.tvgLogo ? (
        <img
          className="item-logo"
          src={item.tvgLogo}
          alt=""
          loading="lazy"
          onError={(event) => {
            event.currentTarget.src = FALLBACK_LOGO;
          }}
        />
      ) : (
        <span className="item-logo placeholder" aria-hidden="true">
          {item.category === 'movie' ? '🎬' : item.category === 'series' ? '📺' : '📡'}
        </span>
      )}
      <span className="item-text">
        <span className="item-title">{item.title}</span>
        {showSeriesMeta && item.seriesMeta ? (
          <span className="item-series">
            {item.seriesMeta.seriesName}
            {item.seriesMeta.season != null && item.seriesMeta.episode != null
              ? ` • ${formatSeasonEpisode(item.seriesMeta.season, item.seriesMeta.episode)}`
              : ''}
          </span>
        ) : null}
      </span>
      <span className="item-group">{item.groupTitle}</span>
      <button
        type="button"
        className="row-play-btn"
        data-testid="row-play-btn"
        aria-label={`Reproduzir ${item.title}`}
        title={`Reproduzir ${item.title}`}
        onClick={(event) => {
          event.stopPropagation();
          onPlay(item);
        }}
      >
        ▶
      </button>
      <button
        type="button"
        className="fav-toggle"
        aria-pressed={item.isFavorite}
        aria-label={item.isFavorite ? `Remover ${item.title} dos favoritos` : `Adicionar ${item.title} aos favoritos`}
        onClick={(event) => {
          event.stopPropagation();
          onToggleFavorite(item);
        }}
      >
        {item.isFavorite ? '★' : '☆'}
      </button>
    </div>
  );
}