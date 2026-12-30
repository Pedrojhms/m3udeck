import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@m3udeck/contracts';
import { CatalogService } from './catalog.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

let dir: string;
let store: Store;
let catalog: CatalogService;

function makeSource(id: string, location: string): PlaylistSource {
  return {
    id,
    name: `Fonte ${id}`,
    kind: 'file',
    location,
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-catalog-'));
  store = new Store(dir);
  catalog = new CatalogService(store);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  const fileA = path.join(dir, 'a.m3u');
  const fileB = path.join(dir, 'b.m3u');
  writeFileSync(
    fileA,
    [
      '#EXTM3U',
      '#EXTINF:-1 group-title="Notícias",Canal Um',
      'https://stream.example/um.m3u8',
      '#EXTINF:-1 group-title="Notícias",Canal Dois',
      'https://stream.example/dois.m3u8',
      '#EXTINF:-1 group-title="Filmes",Filme A',
      'https://stream.example/filme-a.mp4',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    fileB,
    ['#EXTM3U', '#EXTINF:-1 group-title="Esportes",Esporte Um', 'https://stream.example/esp.m3u8'].join(
      '\n',
    ),
    'utf8',
  );
  const sync = new SyncService(store);
  store.saveSources([makeSource('s1', fileA), makeSource('s2', fileB)]);
  await sync.syncSource(store.loadSources()[0]!);
  await sync.syncSource(store.loadSources()[1]!);
}

describe('CatalogService', () => {
  it('filtra por categoria, fonte e grupo', async () => {
    await seed();
    expect(catalog.query({ category: 'live' }).total).toBe(3);
    expect(catalog.query({ category: 'movie' }).total).toBe(1);
    expect(catalog.query({ sourceId: 's2' }).total).toBe(1);
    expect(catalog.query({ groupTitle: 'notícias' }).total).toBe(2);
  });

  it('busca rápida por título, grupo e tvg-name', async () => {
    await seed();
    expect(catalog.query({ search: 'canal um' }).total).toBe(1);
    expect(catalog.query({ search: 'esporte' }).total).toBe(1);
    expect(catalog.query({ search: 'inexistente' }).total).toBe(0);
  });

  it('pagina com offset/limit e reporta total', async () => {
    await seed();
    const page = catalog.query({ limit: 2, offset: 0 });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(4);
    expect(page.offset).toBe(0);
    expect(page.limit).toBe(2);
    const page2 = catalog.query({ limit: 2, offset: 2 });
    expect(page2.items).toHaveLength(2);
    expect(page2.items.map((i) => i.id)).not.toContain(page.items[0]!.id);
  });

  it('favoritesOnly e recentOnly', async () => {
    await seed();
    const all = catalog.query({ limit: 500 });
    const firstId = all.items[0]!.id;
    catalog.toggleFavorite(firstId);
    expect(catalog.query({ favoritesOnly: true }).total).toBe(1);

    store.recordWatch(all.items[1]!.id, '2026-12-27T10:00:00.000Z');
    store.recordWatch(all.items[2]!.id, '2026-12-28T10:00:00.000Z');
    const recent = catalog.query({ recentOnly: true, limit: 10 });
    expect(recent.total).toBe(2);
    expect(recent.items[0]!.lastWatchedAt).toBe('2026-12-28T10:00:00.000Z');
  });

  it('listGroups agrega por grupo com contagem', async () => {
    await seed();
    const groups = catalog.listGroups();
    const noticias = groups.find((g) => g.name === 'Notícias');
    expect(noticias?.count).toBe(2);
    expect(noticias?.category).toBe('live');
    const filtered = catalog.listGroups('movie');
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.name).toBe('Filmes');
  });

  it('toggleFavorite retorna o novo estado', async () => {
    await seed();
    const id = catalog.query({ limit: 1 }).items[0]!.id;
    expect(catalog.toggleFavorite(id)).toEqual({ itemId: id, isFavorite: true });
    expect(catalog.toggleFavorite(id)).toEqual({ itemId: id, isFavorite: false });
  });

  it('setFavorite é idempotente por estado (nitpick #6)', async () => {
    await seed();
    const id = catalog.query({ limit: 1 }).items[0]!.id;
    expect(catalog.setFavorite(id, true)).toEqual({ itemId: id, isFavorite: true });
    // Repetir o mesmo valor converge — não alterna como toggleFavorite.
    expect(catalog.setFavorite(id, true)).toEqual({ itemId: id, isFavorite: true });
    expect(catalog.setFavorite(id, false)).toEqual({ itemId: id, isFavorite: false });
    expect(catalog.setFavorite(id, false)).toEqual({ itemId: id, isFavorite: false });
    expect(catalog.query({ favoritesOnly: true }).total).toBe(0);
  });

  it("filtra pelo rótulo '(Sem grupo)' devolvido por listGroups", async () => {
    const file = path.join(dir, 'sem-grupo.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Sem Grupo', 'https://stream.example/sg.m3u8'].join('\n'),
      'utf8',
    );
    const source = makeSource('s3', file);
    store.saveSources([...store.loadSources(), source]);
    await new SyncService(store).syncSource(source);

    const groups = catalog.listGroups();
    const semGrupo = groups.find((g) => g.name === '(Sem grupo)');
    expect(semGrupo).toBeDefined();
    expect(semGrupo!.count).toBe(1);

    const page = catalog.query({ groupTitle: '(Sem grupo)' });
    expect(page.total).toBe(1);
    expect(page.items[0]!.title).toBe('Sem Grupo');
  });

  it('esconde itens de fontes desabilitadas (enabled: false)', async () => {
    await seed();
    const sources = store.loadSources();
    const s2 = sources.find((s) => s.id === 's2')!;
    s2.enabled = false;
    store.saveSources(sources);

    expect(catalog.query({ limit: 500 }).total).toBe(3); // s1 intacto, s2 oculto
    expect(catalog.query({ sourceId: 's2' }).total).toBe(0);
    expect(catalog.listGroups().find((g) => g.name === 'Esportes')).toBeUndefined();
  });
});

describe('filtro de grupo com não-ASCII (bug t_434ff571)', () => {
  async function seedGroup(groupTitle: string, file: string, entries: string[]): Promise<void> {
    const lines = ['#EXTM3U'];
    for (const entry of entries) {
      const [title, url] = entry.split('|') as [string, string];
      lines.push(`#EXTINF:-1 group-title="${groupTitle}",${title}`, url);
    }
    writeFileSync(file, lines.join('\n'), 'utf8');
    const source = makeSource(`s-${path.basename(file, '.m3u')}`, file);
    store.saveSources([...store.loadSources(), source]);
    await new SyncService(store).syncSource(source);
  }

  it('casa grupo não-ASCII em maiúsculas pelo nome exato', async () => {
    await seedGroup(
      'LANÇAMENTOS / LEGENDADOS ✅',
      path.join(dir, 'lancamentos.m3u'),
      ['Filme Um|https://stream.example/um.mp4', 'Filme Dois|https://stream.example/dois.mp4'],
    );

    const page = catalog.query({ category: 'movie', groupTitle: 'LANÇAMENTOS / LEGENDADOS ✅' });
    expect(page.total).toBe(2);
    expect(page.items.map((i) => i.title).sort()).toEqual(['Filme Dois', 'Filme Um']);
    expect(page.items.every((i) => i.groupTitle === 'LANÇAMENTOS / LEGENDADOS ✅')).toBe(true);
  });

  it('mantém filtro case-insensitive para nomes ASCII', async () => {
    await seedGroup(
      'ESPORTES',
      path.join(dir, 'esportes.m3u'),
      ['Esporte Um|https://stream.example/esp.m3u8'],
    );

    expect(catalog.query({ groupTitle: 'esportes' }).total).toBe(1);
    expect(catalog.query({ groupTitle: 'ESPORTES' }).total).toBe(1);
  });

  it("rótulo '(Sem grupo)' continua casando group_title vazio", async () => {
    writeFileSync(
      path.join(dir, 'sem-grupo.m3u'),
      ['#EXTM3U', '#EXTINF:-1,Sem Grupo', 'https://stream.example/sg.m3u8'].join('\n'),
      'utf8',
    );
    const source = makeSource('s-sem-grupo', path.join(dir, 'sem-grupo.m3u'));
    store.saveSources([...store.loadSources(), source]);
    await new SyncService(store).syncSource(source);

    const page = catalog.query({ groupTitle: '(Sem grupo)' });
    expect(page.total).toBe(1);
    expect(page.items[0]!.title).toBe('Sem Grupo');
  });
});