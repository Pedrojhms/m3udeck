import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlaylistSource } from '@m3udeck/contracts';
import { Store } from './store.js';
import { SyncService } from './sync.js';
import { createFetchOpener } from '../test/fixtures/http.js';

let dir: string;
let store: Store;
let sync: SyncService;
let server: Server;
let serverUrl: string;

function baseSource(overrides: Partial<PlaylistSource>): PlaylistSource {
  return {
    id: 'src-1',
    name: 'Fonte teste',
    kind: 'url',
    location: 'https://example.com/list.m3u',
    categoryHint: 'auto',
    enabled: true,
    autoRefresh: false,
    lastSyncedAt: null,
    itemCount: 0,
    lastError: null,
    ...overrides,
  };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-sync-'));
  store = new Store(dir);
  // O Core não conhece HTTP (ADR-004 §1): o teste injeta um opener fetch sobre
  // o servidor local — mesma superfície que o Desktop injeta em produção.
  sync = new SyncService(store, createFetchOpener());
  server = createServer((req, res) => {
    if (req.url === '/list.m3u') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(
        [
          '#EXTM3U',
          '#EXTINF:-1 group-title="Canais",Canal Alpha',
          'https://stream.example/alpha.m3u8',
          '#EXTINF:-1 group-title="Canais",Canal Beta',
          'https://stream.example/beta.m3u8',
        ].join('\n'),
      );
    } else if (req.url === '/broken.m3u') {
      res.writeHead(500);
      res.end('oops');
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('sem porta');
  serverUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('SyncService', () => {
  it('baixa playlist remota HTTP/HTTPS e persiste o catálogo', async () => {
    const source = baseSource({ location: `${serverUrl}/list.m3u` });
    store.saveSources([source]);
    const result = await sync.syncSource(source);
    expect(result.parsedCount).toBe(2);
    expect(result.warningsCount).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(source.lastSyncedAt).not.toBeNull();
    expect(source.itemCount).toBe(2);
    expect(source.lastError).toBeNull();
    expect(store.loadItems()).toHaveLength(2);
  });

  it('rejeita esquema não HTTP/HTTPS em fonte remota', async () => {
    const source = baseSource({ location: 'ftp://example.com/list.m3u' });
    store.saveSources([source]);
    await expect(sync.syncSource(source)).rejects.toThrow(/Esquema não suportado/);
    expect(source.lastError).toMatch(/Esquema não suportado/);
  });

  it('registra lastError em falha HTTP e persiste a fonte', async () => {
    const source = baseSource({ location: `${serverUrl}/broken.m3u` });
    store.saveSources([source]);
    await expect(sync.syncSource(source)).rejects.toThrow(/500/);
    const persisted = store.loadSources()[0]!;
    expect(persisted.lastError).toMatch(/500/);
    expect(persisted.lastSyncedAt).toBeNull();
  });

  it('lê arquivo local .m3u com caminhos absolutos', async () => {
    const file = path.join(dir, 'local.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Local Um', 'https://stream.example/local.m3u8'].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file });
    store.saveSources([source]);
    const result = await sync.syncSource(source);
    expect(result.parsedCount).toBe(1);
  });

  it('falha em arquivo local inexistente com mensagem clara', async () => {
    const source = baseSource({ kind: 'file', location: path.join(dir, 'nao-existe.m3u') });
    store.saveSources([source]);
    await expect(sync.syncSource(source)).rejects.toThrow(/Falha ao ler arquivo local/);
  });

  it('preserva favoritos entre re-sincronizações via ID determinístico', async () => {
    const file = path.join(dir, 'local.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Canal X', 'https://stream.example/x.m3u8'].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file });
    store.saveSources([source]);
    const first = await sync.syncSource(source);
    const itemId = store.loadItems()[0]!.id;
    store.toggleFavorite(itemId);

    const second = await sync.syncSource(source);
    expect(second.parsedCount).toBe(1);
    const itemAfter = store.loadItems()[0]!;
    expect(itemAfter.id).toBe(itemId);
    expect(itemAfter.isFavorite).toBe(true);
    expect(first.source.id).toBe(second.source.id);
  });

  it('deduplica entradas repetidas pelo ID determinístico', async () => {
    const file = path.join(dir, 'dup.m3u');
    writeFileSync(
      file,
      [
        '#EXTM3U',
        '#EXTINF:-1,Dup',
        'https://stream.example/dup.m3u8',
        '#EXTINF:-1,Dup',
        'https://stream.example/dup.m3u8',
        '#EXTINF:-1,Unico',
        'https://stream.example/uni.m3u8',
      ].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file });
    store.saveSources([source]);
    const result = await sync.syncSource(source);
    expect(result.parsedCount).toBe(2);
    expect(result.warningsCount).toBe(1); // duplicata contabilizada como aviso
    const items = store.loadItems();
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
  });

  it('sync não sobrescreve edições concorrentes de updateSource', async () => {
    const file = path.join(dir, 'lenta.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Canal Lento', 'https://stream.example/lento.m3u8'].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file, name: 'Original' });
    store.saveSources([source]);
    // Edição concorrente durante o "download": renomeia e desabilita a fonte.
    const editing = store.loadSources()[0]!;
    editing.name = 'Renomeada';
    editing.enabled = false;
    store.saveSources([editing]);
    await sync.syncSource(source);
    const persisted = store.loadSources()[0]!;
    expect(persisted.name).toBe('Renomeada');
    expect(persisted.enabled).toBe(false);
    expect(persisted.lastSyncedAt).not.toBeNull();
    expect(persisted.itemCount).toBe(1);
  });

  it('#9: syncs concorrentes da MESMA fonte são serializados pelo lock', async () => {
    const events: string[] = [];
    let n = 0;
    const tracked = new SyncService(store, {
      async openRemoteStream() {
        const label = `${(n += 1)}`;
        events.push(`start:${label}`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        events.push(`end:${label}`);
        const bytes = new TextEncoder().encode(
          ['#EXTM3U', '#EXTINF:-1,Canal', 'https://stream.example/x.m3u8'].join('\n'),
        );
        async function* body(): AsyncGenerator<Uint8Array> {
          yield bytes;
        }
        return { body: body(), totalBytes: bytes.byteLength };
      },
    });
    const source = baseSource({ location: 'https://example.com/x.m3u' });
    store.saveSources([source]);
    // UI do Desktop + gateway disparam syncs simultâneos da mesma fonte.
    const [first, second] = await Promise.all([
      tracked.syncSource(source),
      tracked.syncSource(source),
    ]);
    expect(first.parsedCount).toBe(1);
    expect(second.parsedCount).toBe(1);
    // Serialização: o segundo sync só começa depois que o primeiro termina.
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
  });

  it('#9: fontes diferentes continuam paralelas (lock é por fonte)', async () => {
    const events: string[] = [];
    let n = 0;
    const tracked = new SyncService(store, {
      async openRemoteStream() {
        const label = `${(n += 1)}`;
        events.push(`start:${label}`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        events.push(`end:${label}`);
        const bytes = new TextEncoder().encode(
          ['#EXTM3U', '#EXTINF:-1,Canal', 'https://stream.example/x.m3u8'].join('\n'),
        );
        async function* body(): AsyncGenerator<Uint8Array> {
          yield bytes;
        }
        return { body: body(), totalBytes: bytes.byteLength };
      },
    });
    const a = baseSource({ id: 'src-a', location: 'https://example.com/a.m3u' });
    const b = baseSource({ id: 'src-b', location: 'https://example.com/b.m3u' });
    store.saveSources([a, b]);
    await Promise.all([tracked.syncSource(a), tracked.syncSource(b)]);
    // Paralelismo: ambos os starts antes de qualquer end.
    expect(events[0]).toMatch(/^start:/);
    expect(events[1]).toMatch(/^start:/);
    expect(events.slice(2).every((event) => event.startsWith('end:'))).toBe(true);
  });

  it('#9: falha em um sync não trava o lock da fonte (próximo sync roda)', async () => {
    let calls = 0;
    const tracked = new SyncService(store, {
      async openRemoteStream() {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        const bytes = new TextEncoder().encode(
          ['#EXTM3U', '#EXTINF:-1,Canal', 'https://stream.example/x.m3u8'].join('\n'),
        );
        async function* body(): AsyncGenerator<Uint8Array> {
          yield bytes;
        }
        return { body: body(), totalBytes: bytes.byteLength };
      },
    });
    const source = baseSource({ location: 'https://example.com/x.m3u' });
    store.saveSources([source]);
    // N12: o sync que falha é disparado EM PARALELO com o seguinte — o
    // segundo passa por previous.catch(() => undefined) (o lock não trava
    // após rejeição). Em sequência esse caminho nunca seria exercitado.
    const [first, second] = await Promise.allSettled([
      tracked.syncSource(source),
      tracked.syncSource(source),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(second.status === 'fulfilled' && second.value.parsedCount).toBe(1);
  });
});