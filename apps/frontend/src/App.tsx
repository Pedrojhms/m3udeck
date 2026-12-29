import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EngineDiagnostics, MediaItem, PlaylistSource } from '@m3udeck/contracts';
import { getBridge } from './api/bridge.js';
import { CatalogView, type CatalogSection } from './components/CatalogView.js';
import { PlayerPanel } from './components/PlayerPanel.js';
import { PlaylistsManager } from './components/PlaylistsManager.js';
import { Sidebar, type Section } from './components/Sidebar.js';
import { UpdateBanner } from './components/UpdateBanner.js';
import { usePlayerState } from './hooks/usePlayerState.js';

export function App() {
  const bridge = useMemo(() => getBridge(), []);
  const [section, setSection] = useState<Section>('live');
  const [sources, setSources] = useState<PlaylistSource[]>([]);
  const [selected, setSelected] = useState<MediaItem | null>(null);
  const [diagnostics, setDiagnostics] = useState<EngineDiagnostics | null>(null);
  const playerState = usePlayerState(bridge);

  const refreshSources = useCallback(() => {
    bridge.playlists
      .listSources()
      .then(setSources)
      .catch(() => setSources([]));
  }, [bridge]);

  useEffect(() => {
    refreshSources();
    bridge.player
      .getDiagnostics()
      .then(setDiagnostics)
      .catch(() => setDiagnostics(null));
  }, [bridge, refreshSources]);

  const catalogSection = section as CatalogSection;
  const showCatalog = section !== 'playlists';

  return (
    <div className="app-shell">
      <UpdateBanner bridge={bridge} />
      <Sidebar section={section} onSelect={setSection} />
      <main className="app-main">
        {showCatalog ? (
          <CatalogView
            key={catalogSection}
            bridge={bridge}
            section={catalogSection}
            sources={sources}
            selectedId={selected?.id ?? null}
            onSelect={setSelected}
          />
        ) : (
          <PlaylistsManager bridge={bridge} sources={sources} onChanged={refreshSources} />
        )}
      </main>
      <PlayerPanel
        bridge={bridge}
        selected={selected}
        state={playerState}
        diagnostics={diagnostics}
        onDiagnostics={setDiagnostics}
      />
    </div>
  );
}