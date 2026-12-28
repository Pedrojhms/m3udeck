import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PlaylistService } from './playlists.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

function makeService(): { service: PlaylistService; store: Store; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'iptv-playlists-'));
  const store = new Store(dir);
  const service = new PlaylistService(store, new SyncService(store));
  return { service, store, dir };
}

describe('PlaylistService', () => {
  it('listSources retorna vazio em store novo', () => {
    const { service, dir } = makeService();
    expect(service.listSources()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource cria fonte validada com defaults corretos', () => {
    const { service, store, dir } = makeService();
    const source = service.addSource({
      name: '  Minhas Canais  ',
      kind: 'url',
      location: '  https://example.com/list.m3u  ',
    });
    expect(source.name).toBe('Minhas Canais');
    expect(source.location).toBe('https://example.com/list.m3u');
    expect(source.kind).toBe('url');
    expect(source.categoryHint).toBe('auto');
    expect(source.enabled).toBe(true);
    expect(source.autoRefresh).toBe(false);
    expect(source.lastSyncedAt).toBeNull();
    expect(source.itemCount).toBe(0);
    expect(source.lastError).toBeNull();
    expect(service.listSources()).toHaveLength(1);
    expect(store.loadSources()[0]!.id).toBe(source.id);
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource preserva categoryHint e autoRefresh informados', () => {
    const { service, dir } = makeService();
    const source = service.addSource({
      name: 'Filmes',
      kind: 'file',
      location: 'C:\\plays\\filmes.m3u',
      categoryHint: 'movie',
      autoRefresh: true,
    });
    expect(source.categoryHint).toBe('movie');
    expect(source.autoRefresh).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource rejeita nome vazio (ou só espaços)', () => {
    const { service, dir } = makeService();
    expect(() =>
      service.addSource({ name: '   ', kind: 'url', location: 'https://a.com/x.m3u' }),
    ).toThrow('Nome da fonte não pode ser vazio');
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource rejeita URL não HTTP/HTTPS', () => {
    const { service, dir } = makeService();
    expect(() =>
      service.addSource({ name: 'X', kind: 'url', location: 'ftp://a.com/x.m3u' }),
    ).toThrow('HTTP/HTTPS');
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource rejeita caminho local relativo', () => {
    const { service, dir } = makeService();
    expect(() =>
      service.addSource({ name: 'X', kind: 'file', location: 'plays/relativo.m3u' }),
    ).toThrow('caminho absoluto');
    rmSync(dir, { recursive: true, force: true });
  });

  it('addSource aceita caminho absoluto local com espaços nas bordas (trim antes de validar)', () => {
    const { service, dir } = makeService();
    const source = service.addSource({
      name: 'Local',
      kind: 'file',
      location: '  C:\\Minhas Playlists\\a.m3u  ',
    });
    expect(source.location).toBe('C:\\Minhas Playlists\\a.m3u');
    rmSync(dir, { recursive: true, force: true });
  });

  it('updateSource aplica patch parcial', () => {
    const { service, store, dir } = makeService();
    const source = service.addSource({ name: 'Original', kind: 'url', location: 'https://a.com/x.m3u' });
    const updated = service.updateSource(source.id, {
      name: ' Renomeada ',
      enabled: false,
      autoRefresh: true,
    });
    expect(updated.name).toBe('Renomeada');
    expect(updated.enabled).toBe(false);
    expect(updated.autoRefresh).toBe(true);
    expect(updated.categoryHint).toBe('auto'); // inalterado
    const persisted = store.loadSources().find((s) => s.id === source.id)!;
    expect(persisted.name).toBe('Renomeada');
    expect(persisted.enabled).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('updateSource rejeita nome vazio e fonte inexistente', () => {
    const { service, dir } = makeService();
    const source = service.addSource({ name: 'X', kind: 'url', location: 'https://a.com/x.m3u' });
    expect(() => service.updateSource(source.id, { name: '  ' })).toThrow(
      'Nome da fonte não pode ser vazio',
    );
    expect(() => service.updateSource('nao-existe', { enabled: false })).toThrow(
      'Fonte não encontrada',
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('removeSource remove a fonte e seus itens do catálogo', async () => {
    const { service, store, dir } = makeService();
    const file = path.join(dir, 'lista.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Canal', 'https://stream.example/c.m3u8'].join('\n'),
      'utf8',
    );
    const source = service.addSource({ name: 'Local', kind: 'file', location: file });
    await new SyncService(store).syncSource(source);
    expect(store.loadItems()).toHaveLength(1);
    service.removeSource(source.id);
    expect(service.listSources()).toHaveLength(0);
    expect(store.loadItems()).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('removeSource fonte inexistente lança', () => {
    const { service, dir } = makeService();
    expect(() => service.removeSource('nao-existe')).toThrow('Fonte não encontrada');
    rmSync(dir, { recursive: true, force: true });
  });

  it('syncSource fonte inexistente lança', async () => {
    const { service, dir } = makeService();
    await expect(service.syncSource('nao-existe')).rejects.toThrow('Fonte não encontrada');
    rmSync(dir, { recursive: true, force: true });
  });
});