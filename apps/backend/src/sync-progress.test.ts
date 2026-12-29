import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type PlaylistSyncProgress, type PlaylistSource } from '@m3udeck/contracts';
import type { CatalogService } from '@m3udeck/core';
import { PlaylistService, Store, SyncService } from '@m3udeck/core';
import { registerIpcHandlers } from './ipc.js';
import type { IPlayerEngine } from './player-engine.js';
import { createRemoteStreamOpener } from './remote-stream.js';

// Opener de produção sobre os servidores locais de teste — mesma superfície
// que o Desktop injeta no SyncService (ADR-004 §1).
const opener = createRemoteStreamOpener();

/**
 * Evento PLAYLIST_SYNC_PROGRESS: o SyncService emite as fases
 * download/parse/persist, o PlaylistService repassa o hook e o handler IPC
 * publica para a janela focada via webContents.send.
 *
 * Isolamento por teste (convenção do repo — cada teste casa recursos únicos,
 * como o named pipe do motor mpv): store temporário próprio via mkdtempSync e
 * servidor HTTP em porta efêmera; nenhum teste toca o userData real nem URLs
 * reais de `channels/`.
 */

interface FakeWindow {
  webContents: { send: (channel: string, payload: unknown) => void };
}

const mock = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const state: { focused: FakeWindow | null } = { focused: null };
  return { handlers, state };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      mock.handlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getFocusedWindow: (): FakeWindow | null => mock.state.focused,
  },
  dialog: {
    showOpenDialog: async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({
      canceled: true,
      filePaths: [],
    }),
  },
}));

let dir: string;
let store: Store;
const servers: Server[] = [];

function makeIsolatedStore(): Store {
  dir = mkdtempSync(path.join(tmpdir(), 'iptv-sync-progress-'));
  store = new Store(dir);
  return store;
}

function baseSource(overrides: Partial<PlaylistSource>): PlaylistSource {
  return {
    id: 'src-progress',
    name: 'Fonte progresso',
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

const BODY = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="Canais",Canal Alpha',
  'https://stream.example/alpha.m3u8',
  '#EXTINF:-1 group-title="Canais",Canal Beta',
  'https://stream.example/beta.m3u8',
].join('\n');
const BODY_BYTES = Buffer.byteLength(BODY, 'utf8');

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise<void>((resolve, reject) =>
      server?.close((err) => (err ? reject(err) : resolve())),
    );
  }
  store.close();
  rmSync(dir, { recursive: true, force: true });
  mock.state.focused = null;
});

function phasesOf(events: PlaylistSyncProgress[]): string[] {
  return events.map((e) => e.phase);
}

describe('SyncService — progresso em fases download/parse/persist', () => {
  it('download remoto emite receivedBytes/totalBytes por chunk, parse incremental e persist', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const server = createServer((_req, res) => {
      // Content-Length explícito: caminho "total conhecido" do progresso.
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(BODY_BYTES),
      });
      res.end(BODY);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('sem porta');

    const source = baseSource({ location: `http://127.0.0.1:${address.port}/list.m3u` });
    isolated.saveSources([source]);
    const events: PlaylistSyncProgress[] = [];
    const result = await sync.syncSource(source, {
      onProgress: (progress) => events.push(progress),
    });

    expect(result.parsedCount).toBe(2);
    const downloads = events.filter((e) => e.phase === 'download');
    expect(downloads.length).toBeGreaterThanOrEqual(1);
    const lastDownload = downloads[downloads.length - 1]!;
    expect(lastDownload.receivedBytes).toBe(BODY_BYTES);
    expect(lastDownload.totalBytes).toBe(BODY_BYTES);
    for (const event of downloads) {
      expect(event.sourceId).toBe(source.id);
      expect(event.receivedBytes).toBeGreaterThan(0);
    }
    const parses = events.filter((e) => e.phase === 'parse');
    expect(parses.length).toBeGreaterThanOrEqual(1);
    expect(parses[parses.length - 1]!.parsedCount).toBe(2);
    const persists = events.filter((e) => e.phase === 'persist');
    expect(persists).toHaveLength(1);
    expect(persists[0]!.sourceId).toBe(source.id);
    // Ordem das fases: todos os downloads antes do primeiro parse, e o
    // persist depois do último parse.
    const order = phasesOf(events);
    expect(order.indexOf('parse')).toBeGreaterThan(order.lastIndexOf('download'));
    expect(order.indexOf('persist')).toBe(order.length - 1);
    expect(order.indexOf('persist')).toBeGreaterThan(order.lastIndexOf('parse'));
  });

  it('servidor sem Content-Length (chunked) emite download com totalBytes indefinido', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const server = createServer((_req, res) => {
      // Sem Content-Length o Node entrega em chunked: totalBytes fica
      // indefinido e o renderer deve degrada para barra indeterminada.
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(BODY);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('sem porta');

    const source = baseSource({ location: `http://127.0.0.1:${address.port}/chunked.m3u` });
    isolated.saveSources([source]);
    const events: PlaylistSyncProgress[] = [];
    const result = await sync.syncSource(source, {
      onProgress: (progress) => events.push(progress),
    });

    expect(result.parsedCount).toBe(2);
    const downloads = events.filter((e) => e.phase === 'download');
    expect(downloads.length).toBeGreaterThanOrEqual(1);
    for (const event of downloads) expect(event.totalBytes).toBeUndefined();
    const lastDownload = downloads[downloads.length - 1]!;
    expect(lastDownload.receivedBytes).toBe(BODY_BYTES);
  });

  it('servidor gzip com Content-Length: totalBytes indefinido (fetch descomprime o corpo)', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const compressed = gzipSync(Buffer.from(BODY, 'utf8'));
    const server = createServer((_req, res) => {
      // content-length permanece com o tamanho COMPRIMIDO; o fetch manda
      // accept-encoding e descomprime o corpo — receivedBytes soma bytes
      // descomprimidos, então totalBytes não pode ser o length cru.
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-encoding': 'gzip',
        'content-length': String(compressed.byteLength),
      });
      res.end(compressed);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('sem porta');

    const source = baseSource({ location: `http://127.0.0.1:${address.port}/gzip.m3u` });
    isolated.saveSources([source]);
    const events: PlaylistSyncProgress[] = [];
    const result = await sync.syncSource(source, {
      onProgress: (progress) => events.push(progress),
    });

    expect(result.parsedCount).toBe(2);
    const downloads = events.filter((e) => e.phase === 'download');
    expect(downloads.length).toBeGreaterThanOrEqual(1);
    // Sob compressão o total é indeterminado (barra indeterminada no renderer).
    for (const event of downloads) expect(event.totalBytes).toBeUndefined();
    const lastDownload = downloads[downloads.length - 1]!;
    // receivedBytes conta o corpo DESCOMPRIMIDO, nunca excedendo o real.
    expect(lastDownload.receivedBytes).toBe(BODY_BYTES);
    expect(compressed.byteLength).toBeLessThan(BODY_BYTES);
  });

  it('parse incremental: fixture de 2500 itens emite 1000, 2000 e final exato em ordem crescente', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const lines = ['#EXTM3U'];
    for (let i = 0; i < 2500; i += 1) {
      lines.push(`#EXTINF:-1 group-title="Canais",Canal ${i}`);
      lines.push(`https://stream.example/c${i}.m3u8`);
    }
    const largeBody = lines.join('\n');
    const largeBytes = Buffer.byteLength(largeBody, 'utf8');
    const server = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(largeBytes),
      });
      res.end(largeBody);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('sem porta');

    const source = baseSource({ location: `http://127.0.0.1:${address.port}/large.m3u` });
    isolated.saveSources([source]);
    const events: PlaylistSyncProgress[] = [];
    const result = await sync.syncSource(source, {
      onProgress: (progress) => events.push(progress),
    });

    expect(result.parsedCount).toBe(2500);
    const parses = events.filter((e) => e.phase === 'parse');
    // Ramo do intervalo (a cada 1000 itens aceitos) + valor final exato, em
    // ordem crescente e sem duplicar no múltiplo exato do intervalo.
    expect(parses.map((e) => e.parsedCount)).toEqual([1000, 2000, 2500]);
    for (const event of parses) expect(event.sourceId).toBe(source.id);
  });

  it('arquivo local não emite download; parse final exato e persist único', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const file = path.join(dir, 'local.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Local Um', 'https://stream.example/local.m3u8'].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file });
    isolated.saveSources([source]);
    const events: PlaylistSyncProgress[] = [];
    await sync.syncSource(source, { onProgress: (progress) => events.push(progress) });

    expect(events.some((e) => e.phase === 'download')).toBe(false);
    const parses = events.filter((e) => e.phase === 'parse');
    expect(parses[parses.length - 1]!.parsedCount).toBe(1);
    expect(events.filter((e) => e.phase === 'persist')).toHaveLength(1);
  });

  it('sem onProgress o sync segue normal (nenhum evento, catálogo persistido)', async () => {
    const isolated = makeIsolatedStore();
    const sync = new SyncService(isolated, opener);
    const file = path.join(dir, 'sem-hook.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Sem Hook', 'https://stream.example/hook.m3u8'].join('\n'),
      'utf8',
    );
    const source = baseSource({ kind: 'file', location: file });
    isolated.saveSources([source]);
    const result = await sync.syncSource(source);
    expect(result.parsedCount).toBe(1);
    expect(isolated.loadItems()).toHaveLength(1);
  });
});

describe('PlaylistService.syncSource repassa onProgress', () => {
  it('o hook chega ao SyncService com o sourceId correto', async () => {
    const isolated = makeIsolatedStore();
    const service = new PlaylistService(isolated, new SyncService(isolated, opener));
    const file = path.join(dir, 'repasse.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Repasse', 'https://stream.example/repasse.m3u8'].join('\n'),
      'utf8',
    );
    const source = service.addSource({ name: 'Repasse', kind: 'file', location: file });
    const events: PlaylistSyncProgress[] = [];
    const result = await service.syncSource(source.id, {
      onProgress: (progress) => events.push(progress),
    });

    expect(result.parsedCount).toBe(1);
    expect(events.length).toBeGreaterThanOrEqual(2);
    for (const event of events) expect(event.sourceId).toBe(source.id);
    expect(events[events.length - 1]!.phase).toBe('persist');
  });
});

describe('IPC — PLAYLIST_SYNC_PROGRESS publicado na janela focada', () => {
  it('handler de sync publica cada fase via webContents.send da janela focada', async () => {
    const isolated = makeIsolatedStore();
    const playlists = new PlaylistService(isolated, new SyncService(isolated, opener));
    registerIpcHandlers({
      playlists,
      catalog: {} as unknown as CatalogService,
      player: {} as unknown as IPlayerEngine,
    });
    const sent: Array<{ channel: string; payload: PlaylistSyncProgress }> = [];
    mock.state.focused = {
      webContents: {
        send: (channel: string, payload: unknown): void => {
          sent.push({ channel, payload: payload as PlaylistSyncProgress });
        },
      },
    };
    const file = path.join(dir, 'ipc.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,IPC Um', 'https://stream.example/ipc1.m3u8'].join('\n'),
      'utf8',
    );
    const source = playlists.addSource({ name: 'IPC', kind: 'file', location: file });

    const handler = mock.handlers.get(IPC_CHANNELS.PLAYLIST_SYNC_SOURCE);
    expect(handler, 'handler de sync não registrado').toBeDefined();
    // O Electron entrega o evento IPC como primeiro argumento do handler.
    await handler!({}, source.id);

    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const event of sent) expect(event.channel).toBe(IPC_CHANNELS.PLAYLIST_SYNC_PROGRESS);
    for (const event of sent) expect(event.payload.sourceId).toBe(source.id);
    const order = sent.map((e) => e.payload.phase);
    expect(order[order.length - 1]).toBe('persist');
    expect(order).toContain('parse');
  });

  it('sem janela focada o sync resolve sem publicar (nenhum crash)', async () => {
    const isolated = makeIsolatedStore();
    const playlists = new PlaylistService(isolated, new SyncService(isolated, opener));
    registerIpcHandlers({
      playlists,
      catalog: {} as unknown as CatalogService,
      player: {} as unknown as IPlayerEngine,
    });
    mock.state.focused = null;
    const file = path.join(dir, 'nofocus.m3u');
    writeFileSync(
      file,
      ['#EXTM3U', '#EXTINF:-1,Sem Foco', 'https://stream.example/nofocus.m3u8'].join('\n'),
      'utf8',
    );
    const source = playlists.addSource({ name: 'Sem Foco', kind: 'file', location: file });

    const handler = mock.handlers.get(IPC_CHANNELS.PLAYLIST_SYNC_SOURCE);
    const result = (await handler!({}, source.id)) as { parsedCount: number };
    expect(result.parsedCount).toBe(1);
  });
});