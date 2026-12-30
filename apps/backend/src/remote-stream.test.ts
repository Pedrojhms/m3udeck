import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createRemoteStreamOpener } from './remote-stream.js';

/**
 * Opener de produção (apps/backend/src/remote-stream.ts) contra servidores
 * locais: user-agent fixo, status não-OK vira `Falha no download (<status>
 * <statusText>)` e corpo nulo (204) vira stream vazio. O Core não conhece
 * rede (ADR-004 §1) — este é o surface que o Desktop injeta no SyncService,
 * coberto aqui para que a implementação injetada não regreda sem o gate do
 * backend notar.
 */

const opener = createRemoteStreamOpener();
const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    await new Promise<void>((resolve, reject) =>
      server?.close((err) => (err ? reject(err) : resolve())),
    );
  }
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('sem porta');
  return `http://127.0.0.1:${address.port}`;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += Buffer.from(chunk).toString('utf8');
  return text;
}

describe('createRemoteStreamOpener — opener de produção', () => {
  it('envia o user-agent fixo e devolve o corpo com totalBytes do Content-Length', async () => {
    const body = '#EXTM3U\n#EXTINF:-1,Canal\nhttps://stream.example/a.m3u8\n';
    let seenUserAgent: string | undefined;
    const server = createServer((req, res) => {
      seenUserAgent = req.headers['user-agent'];
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(body, 'utf8')),
      });
      res.end(body);
    });
    const base = await listen(server);
    const { body: stream, totalBytes } = await opener.openRemoteStream(
      `${base}/list.m3u`,
      new AbortController().signal,
    );
    expect(await collect(stream)).toBe(body);
    expect(totalBytes).toBe(Buffer.byteLength(body, 'utf8'));
    expect(seenUserAgent).toBe('iptv-windows-player/0.1');
  });

  it('status não-OK vira Falha no download (<status> <statusText>)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    const base = await listen(server);
    const location = `${base}/sumido.m3u`;
    await expect(
      opener.openRemoteStream(location, new AbortController().signal),
    ).rejects.toThrow(`Falha no download (404 Not Found): ${location}`);
  });

  it('corpo nulo (204) vira stream vazio com totalBytes indefinido', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const base = await listen(server);
    const { body: stream, totalBytes } = await opener.openRemoteStream(
      `${base}/vazio`,
      new AbortController().signal,
    );
    expect(await collect(stream)).toBe('');
    expect(totalBytes).toBeUndefined();
  });
});
