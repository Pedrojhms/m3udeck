import { FormEvent, useEffect, useState } from 'react';
import type {
  IptvBridgeApi,
  PlaylistCategoryHint,
  PlaylistSource,
  PlaylistSourceKind,
} from '@m3udeck/contracts';
import type { IptvBridgeApiWithProgress, PlaylistSyncProgress } from '../api/progress.js';
import { GatewaySettings } from './GatewaySettings.js';
import { SyncProgressBar } from './SyncProgressBar.js';

interface PlaylistsManagerProps {
  bridge: IptvBridgeApi;
  sources: PlaylistSource[];
  onChanged: () => void;
}

interface FormState {
  name: string;
  kind: PlaylistSourceKind;
  location: string;
  categoryHint: PlaylistCategoryHint;
  autoRefresh: boolean;
}

const EMPTY_FORM: FormState = {
  name: '',
  kind: 'url',
  location: '',
  categoryHint: 'auto',
  autoRefresh: false,
};

function formatDate(value: string | null): string {
  if (!value) return 'nunca sincronizada';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR');
}

export function PlaylistsManager({ bridge, sources, onChanged }: PlaylistsManagerProps) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  // Último evento de progresso por fonte (sync em escala): barra + fase ao vivo.
  const [progressBySource, setProgressBySource] = useState<Record<string, PlaylistSyncProgress>>({});

  useEffect(() => {
    const playlists = (bridge as IptvBridgeApiWithProgress).playlists;
    const unsubscribe = playlists.onSyncProgress?.((progress) => {
      setProgressBySource((previous) => ({ ...previous, [progress.sourceId]: progress }));
    });
    return () => {
      unsubscribe?.();
    };
  }, [bridge]);

  const clearProgress = (sourceId: string) => {
    setProgressBySource((previous) => {
      if (!(sourceId in previous)) return previous;
      const next = { ...previous };
      delete next[sourceId];
      return next;
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!form.name.trim() || !form.location.trim()) {
      setMessage({ tone: 'error', text: 'Informe nome e localização da playlist.' });
      return;
    }
    setBusy(true);
    try {
      await bridge.playlists.addSource({
        name: form.name.trim(),
        kind: form.kind,
        location: form.location.trim(),
        categoryHint: form.categoryHint,
        autoRefresh: form.autoRefresh,
      });
      setMessage({ tone: 'ok', text: `Playlist "${form.name.trim()}" adicionada.` });
      setForm(EMPTY_FORM);
      onChanged();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const pickLocalFile = async () => {
    try {
      const path = await bridge.playlists.pickLocalFile();
      if (path) {
        setForm((previous) => ({ ...previous, kind: 'file', location: path }));
      }
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  };

  const sync = async (sourceId: string) => {
    setSyncingId(sourceId);
    setMessage(null);
    clearProgress(sourceId);
    try {
      const result = await bridge.playlists.syncSource(sourceId);
      setMessage({
        tone: 'ok',
        text: `Sincronização concluída: ${result.parsedCount} itens, ${result.warningsCount} avisos.`,
      });
      onChanged();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      // Falhas em escala (timeout de chunk, disco cheio) chegam via `lastError`
      // da fonte: recarrega a lista para exibi-lo no card, sem travar a UI.
      onChanged();
    } finally {
      setSyncingId(null);
      clearProgress(sourceId);
    }
  };

  const patch = async (
    sourceId: string,
    patchInput: Parameters<IptvBridgeApi['playlists']['updateSource']>[1],
  ): Promise<boolean> => {
    try {
      await bridge.playlists.updateSource(sourceId, patchInput);
      onChanged();
      return true;
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  const remove = async (sourceId: string) => {
    if (confirmRemoveId !== sourceId) {
      setConfirmRemoveId(sourceId);
      return;
    }
    setConfirmRemoveId(null);
    try {
      await bridge.playlists.removeSource(sourceId);
      setMessage({ tone: 'ok', text: 'Playlist removida.' });
      onChanged();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <section className="playlists-manager" aria-label="Gerenciar playlists">
      <h1>Gerenciar Playlists</h1>

      <form className="playlist-form" data-testid="add-form" onSubmit={submit}>
        <div className="playlist-form-row">
          <label className="field">
            <span>Nome</span>
            <input
              data-testid="add-name"
              type="text"
              value={form.name}
              placeholder="Minha playlist"
              onChange={(event) => setForm((previous) => ({ ...previous, name: event.target.value }))}
            />
          </label>
          <label className="field">
            <span>Tipo</span>
            <select
              data-testid="add-kind"
              value={form.kind}
              onChange={(event) => setForm((previous) => ({ ...previous, kind: event.target.value as PlaylistSourceKind }))}
            >
              <option value="url">URL remota (HTTP/HTTPS)</option>
              <option value="file">Arquivo local</option>
            </select>
          </label>
        </div>
        <div className="playlist-form-row">
          <label className="field field-grow">
            <span>Localização</span>
            <span className="location-row">
              <input
                data-testid="add-location"
                type="text"
                value={form.location}
                placeholder={form.kind === 'url' ? 'https://exemplo.com/lista.m3u8' : 'C:\\caminho\\lista.m3u8'}
                onChange={(event) => setForm((previous) => ({ ...previous, location: event.target.value }))}
              />
              <button type="button" data-testid="pick-file-btn" onClick={pickLocalFile}>
                Procurar arquivo…
              </button>
            </span>
          </label>
        </div>
        <div className="playlist-form-row">
          <label className="field">
            <span>Categoria</span>
            <select
              data-testid="add-hint"
              value={form.categoryHint}
              onChange={(event) =>
                setForm((previous) => ({ ...previous, categoryHint: event.target.value as PlaylistCategoryHint }))
              }
            >
              <option value="auto">auto</option>
              <option value="live">live</option>
              <option value="movie">movie</option>
            <option value="series">series</option>
            </select>
          </label>
          <label className="field checkbox-field">
            <input
              data-testid="add-autorefresh"
              type="checkbox"
              checked={form.autoRefresh}
              onChange={(event) => setForm((previous) => ({ ...previous, autoRefresh: event.target.checked }))}
            />
            <span>Atualizar automaticamente</span>
          </label>
          <button type="submit" className="primary" data-testid="add-submit" disabled={busy}>
            Adicionar playlist
          </button>
        </div>
      </form>

      {message ? (
        <p className={`manager-message ${message.tone}`} data-testid="manager-message" role="status">
          {message.text}
        </p>
      ) : null}

      <ul className="source-list" data-testid="source-list">
        {sources.length === 0 ? <li className="source-empty">Nenhuma playlist cadastrada.</li> : null}
        {sources.map((source) => (
          <li key={source.id} className="source-card" data-testid="source-card" data-source-id={source.id}>
            <div className="source-main">
              <input
                className="source-name"
                data-testid="source-name"
                aria-label={`Nome da playlist ${source.name}`}
                defaultValue={source.name}
                onBlur={(event) => {
                  const next = event.target.value.trim();
                  if (!next) {
                    // Nome vazio: restaura o valor atual para não dessincronizar o input.
                    event.target.value = source.name;
                    return;
                  }
                  if (next !== source.name) {
                    void patch(source.id, { name: next }).then((ok) => {
                      if (!ok) event.target.value = source.name;
                    });
                  }
                }}
              />
              <span className={`source-kind kind-${source.kind}`}>{source.kind === 'url' ? 'URL' : 'Arquivo'}</span>
              <span className="source-location" title={source.location}>
                {source.location}
              </span>
            </div>
            <div className="source-meta">
              <label className="field checkbox-field">
                <input
                  type="checkbox"
                  data-testid="source-enabled"
                  checked={source.enabled}
                  onChange={(event) => void patch(source.id, { enabled: event.target.checked })}
                />
                <span>Ativa</span>
              </label>
              <label className="field checkbox-field">
                <input
                  type="checkbox"
                  data-testid="source-autorefresh"
                  checked={source.autoRefresh}
                  onChange={(event) => void patch(source.id, { autoRefresh: event.target.checked })}
                />
                <span>Auto-refresh</span>
              </label>
              <label className="field">
                <span>Categoria</span>
                <select
                  data-testid="source-hint"
                  value={source.categoryHint}
                  onChange={(event) => void patch(source.id, { categoryHint: event.target.value as PlaylistCategoryHint })}
                >
                  <option value="auto">auto</option>
                  <option value="live">live</option>
                  <option value="movie">movie</option>
                  <option value="series">series</option>
                </select>
              </label>
              <span className="source-stats">
                {source.itemCount} itens • {formatDate(source.lastSyncedAt)}
              </span>
              {source.lastError ? (
                <span className="source-error" role="alert" data-testid="source-error">
                  {source.lastError}
                </span>
              ) : null}
            </div>
            <div className="source-actions">
              <button type="button" data-testid="sync-btn" disabled={syncingId === source.id} onClick={() => void sync(source.id)}>
                {syncingId === source.id ? 'Sincronizando…' : 'Sincronizar'}
              </button>
              <button
                type="button"
                className={confirmRemoveId === source.id ? 'danger confirm' : 'danger'}
                data-testid="remove-btn"
                onClick={() => void remove(source.id)}
              >
                {confirmRemoveId === source.id ? 'Confirmar remoção?' : 'Remover'}
              </button>
            </div>
            {progressBySource[source.id] ? <SyncProgressBar progress={progressBySource[source.id]!} /> : null}
          </li>
        ))}
      </ul>

      <GatewaySettings bridge={bridge} />
    </section>
  );
}