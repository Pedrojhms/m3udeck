export type Section = 'live' | 'movie' | 'series' | 'favorites' | 'recent' | 'playlists';

const SECTIONS: { id: Section; label: string; icon: string }[] = [
  { id: 'live', label: 'Canais ao vivo', icon: '📡' },
  { id: 'movie', label: 'Filmes', icon: '🎬' },
  { id: 'series', label: 'Séries', icon: '📺' },
  { id: 'favorites', label: 'Favoritos', icon: '★' },
  { id: 'recent', label: 'Recentes', icon: '🕘' },
  { id: 'playlists', label: 'Gerenciar Playlists', icon: '🗂' },
];

interface SidebarProps {
  section: Section;
  onSelect: (section: Section) => void;
  /** Modo Teatro: a sidebar fica oculta (estado preservado, não desmontada). */
  hidden?: boolean;
}

export function Sidebar({ section, onSelect, hidden }: SidebarProps) {
  return (
    <nav className="sidebar" aria-label="Navegação principal" hidden={hidden}>
      <div className="sidebar-brand">
        <span className="sidebar-brand-mark" aria-hidden="true">
          ▶
        </span>
        <span className="sidebar-brand-text">M3UDeck</span>
      </div>
      <ul className="sidebar-nav">
        {SECTIONS.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              className={`sidebar-item${section === entry.id ? ' active' : ''}`}
              aria-current={section === entry.id ? 'page' : undefined}
              onClick={() => onSelect(entry.id)}
            >
              <span className="sidebar-icon" aria-hidden="true">
                {entry.icon}
              </span>
              {entry.label}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}