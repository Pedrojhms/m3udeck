import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaItem, PlaylistSource } from '@iptv/contracts';
import { Store } from './store.js';

const dirs: string[] = [];

function makeStore(): Store {
  const dir = mkdtempSync(path.join(tmpdir(), 'iptv-store-'));
  dirs.push(dir);
  return new Store(dir);
}

function source(id: string): PlaylistSource {
  return {
    id,
    name: `Fonte ${id}`,
    kind: 'url',
    location: `https://example.com/${id}.m3u`,
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
  };
}

function item(id: string, sourceId: string, title: string): MediaItem {
  return {
    id,
    sourceId,
    title,
    streamUrl: `https://stream.example/${id}.m3u8`,
    category: 'live',
    groupTitle: 'Grupo',
    isFavorite: false,
  };
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Store', () => {
  it('persiste e recarrega fontes', () => {
    const store = makeStore();
    store.saveSources([source('s1'), source('s2')]);
    const reloaded = new Store(store.dir).loadSources();
    expect(reloaded).toHaveLength(2);
    expect(reloaded[0]!.id).toBe('s1');
  });

  it('substitui itens de uma fonte sem afetar as outras', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1')]);
    store.replaceItemsForSource('s2', [item('b1', 's2', 'B1')]);
    store.replaceItemsForSource('s1', [item('a2', 's1', 'A2')]);
    const items = store.loadItems();
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.title).sort()).toEqual(['A2', 'B1']);
  });

  it('preserva favoritos e histórico entre re-sincronizações (IDs determinísticos)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('fixed-id', 's1', 'Canal')]);
    store.toggleFavorite('fixed-id');
    store.recordWatch('fixed-id', '2026-12-28T10:00:00.000Z', 42);

    // Re-sync: mesmo ID determinístico, novo título/posição.
    store.replaceItemsForSource('s1', [item('fixed-id', 's1', 'Canal Renomeado')]);

    expect(store.loadFavorites().has('fixed-id')).toBe(true);
    const history = store.loadHistory();
    expect(history['fixed-id']!.lastPositionSec).toBe(42);
  });

  it('remove itens de uma fonte', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1')]);
    store.replaceItemsForSource('s2', [item('b1', 's2', 'B1')]);
    store.removeItemsForSource('s1');
    const items = store.loadItems();
    expect(items).toHaveLength(1);
    expect(items[0]!.sourceId).toBe('s2');
  });

  it('toggleFavorite alterna o estado', () => {
    const store = makeStore();
    expect(store.toggleFavorite('x')).toBe(true);
    expect(store.toggleFavorite('x')).toBe(false);
    expect(store.loadFavorites().has('x')).toBe(false);
  });

  it('findItemById faz lookup indexado e invalida ao substituir/remover (nitpick 6)', () => {
    const store = makeStore();
    store.replaceItemsForSource('s1', [item('a1', 's1', 'A1'), item('a2', 's1', 'A2')]);
    expect(store.findItemById('a1')?.title).toBe('A1');
    expect(store.findItemById('a2')?.title).toBe('A2');
    expect(store.findItemById('z')).toBeUndefined();
    // substituição invalida o índice
    store.replaceItemsForSource('s1', [item('b1', 's1', 'B1')]);
    expect(store.findItemById('a1')).toBeUndefined();
    expect(store.findItemById('b1')?.title).toBe('B1');
    // remoção também invalida
    store.removeItemsForSource('s1');
    expect(store.findItemById('b1')).toBeUndefined();
  });

  it('saveSettings mescla em vez de sobrescrever (nitpick 19)', () => {
    const store = makeStore();
    store.saveSettings({ mpvBinaryPath: 'C:/tools/mpv.exe' });
    // uma segunda gravação (mesmo vazia) não pode perder a primeira chave
    store.saveSettings({});
    expect(store.loadSettings().mpvBinaryPath).toBe('C:/tools/mpv.exe');
  });
});