import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MpvIpcClient, type IpcEvent } from './mpv-ipc.js';

let pipeSeq = 0;
const openClients: MpvIpcClient[] = [];
const openServers: net.Server[] = [];

function nextPipeName(): string {
  pipeSeq += 1;
  return `\\\\.\\pipe\\iptv-ipc-test-${process.pid}-${pipeSeq}`;
}

function startServer(pipeName: string, handler: (line: string, socket: net.Socket) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line.length > 0) handler(line, socket);
          index = buffer.indexOf('\n');
        }
      });
    });
    openServers.push(server);
    server.once('error', reject);
    server.listen(pipeName, () => resolve(server));
  });
}

afterEach(() => {
  for (const client of openClients.splice(0)) client.close();
  for (const server of openServers.splice(0)) server.close();
});

describe('MpvIpcClient', () => {
  it('conecta, envia comando e resolve com a reply correlacionada por request_id', async () => {
    const pipeName = nextPipeName();
    await startServer(pipeName, (line, socket) => {
      const parsed = JSON.parse(line) as { command: unknown[]; request_id: number };
      socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'success' })}\n`);
    });
    const client = new MpvIpcClient(pipeName);
    openClients.push(client);
    await client.connect();
    expect(client.connected).toBe(true);
    const reply = await client.send(['set_property', 'pause', true]);
    expect(reply['error']).toBe('success');
  });

  it('entrega eventos e faz split de mensagens entre chunks', async () => {
    const pipeName = nextPipeName();
    let written = false;
    await startServer(pipeName, (_line, socket) => {
      if (written) return;
      written = true;
      // duas mensagens divididas no meio do newline
      socket.write('{"event":"file-loaded"}\n{"event":"property');
      setTimeout(() => {
        socket.write('-change","name":"pause","data":true}\n');
      }, 10);
    });
    const client = new MpvIpcClient(pipeName);
    openClients.push(client);
    await client.connect();
    const events: IpcEvent[] = [];
    client.onEvent((event) => events.push(event));
    // força um round-trip para dar tempo do servidor escrever
    await client.send(['get_property', 'duration']).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events).toEqual([
      { event: 'file-loaded' },
      { event: 'property-change', name: 'pause', data: true },
    ]);
  });

  it('send rejeita quando o socket fecha com requisição pendente', async () => {
    const pipeName = nextPipeName();
    await startServer(pipeName, (_line, socket) => {
      setTimeout(() => socket.destroy(), 10);
    });
    const client = new MpvIpcClient(pipeName);
    openClients.push(client);
    await client.connect();
    const pending = client.send(['stop']);
    await expect(pending).rejects.toThrow(/Pipe fechado/);
  });

  it('connect rejeita quando o pipe não existe (após esgotar o retry)', async () => {
    const client = new MpvIpcClient('\\\\.\\pipe\\iptv-ipc-test-inexistente', undefined, 300);
    openClients.push(client);
    await expect(client.connect()).rejects.toThrow();
  });

  it('connect tenta de novo até o servidor subir (retry dentro do prazo)', async () => {
    const pipeName = nextPipeName();
    setTimeout(() => {
      void startServer(pipeName, (line, socket) => {
        const parsed = JSON.parse(line) as { request_id: number };
        socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'success' })}\n`);
      });
    }, 150);
    const client = new MpvIpcClient(pipeName, undefined, 3000);
    openClients.push(client);
    await client.connect();
    const reply = await client.send(['get_property', 'duration']);
    expect(reply['error']).toBe('success');
  });

  it('send rejeita quando o mpv responde com error != success', async () => {
    const pipeName = nextPipeName();
    await startServer(pipeName, (line, socket) => {
      const parsed = JSON.parse(line) as { command: unknown[]; request_id: number };
      const first = parsed.command[0];
      const name = typeof first === 'object' && first !== null ? (first as Record<string, unknown>)['name'] : first;
      if (name === 'loadfile') {
        socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'Não foi possível abrir o arquivo' })}\n`);
        return;
      }
      socket.write(`${JSON.stringify({ request_id: parsed.request_id, error: 'success' })}\n`);
    });
    const client = new MpvIpcClient(pipeName);
    openClients.push(client);
    await client.connect();
    await expect(
      client.send([{ name: 'loadfile', url: 'https://a.b/404.ts', flags: 'replace' }]),
    ).rejects.toThrow(/Não foi possível abrir o arquivo/);
  });
});