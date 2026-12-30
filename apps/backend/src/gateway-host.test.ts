import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GatewayStatus } from '@m3udeck/contracts';
import type { CatalogService, PlaylistService } from '@m3udeck/core';
import { Store } from '@m3udeck/core';
import { GatewayHost } from './gateway-host.js';

/**
 * Ciclo de vida do GatewayHost (opt-in do Desktop): off por padrão, token
 * gerado no primeiro enable, persistência em settings.json, restart em
 * troca de porta/token e restore no boot. O servidor Express é real (porta
 * efêmera); os serviços de core são fakes — health/info não os tocam.
 */

const tempDirs: string[] = [];
const stores: Store[] = [];
const hosts: GatewayHost[] = [];

function makeStore(): Store {
  const dir = mkdtempSync(path.join(tmpdir(), 'm3udeck-gateway-host-'));
  tempDirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  return store;
}

function makeHost(store: Store): GatewayHost {
  const host = new GatewayHost({
    store,
    playlists: {} as unknown as PlaylistService,
    catalog: {} as unknown as CatalogService,
    version: '0.2.0-test',
    host: '127.0.0.1',
  });
  hosts.push(host);
  return host;
}

/** Porta livre: sobe um server efêmero, lê a porta e o libera. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function get(url: string): Promise<number> {
  const res = await fetch(url);
  return res.status;
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    await host.dispose().catch(() => undefined);
  }
  // O Store mantém o SQLite (WAL) aberto: fecha antes de apagar o dir,
  // senão o Windows segura o handle e o rmSync falha com EPERM.
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe('GatewayHost (opt-in do Desktop)', () => {
  it('off por padrão: sem servidor, sem token, porta 8787', () => {
    const host = makeHost(makeStore());
    const status = host.getStatus();
    expect(status.enabled).toBe(false);
    expect(status.running).toBe(false);
    expect(status.port).toBe(8787);
    expect(status.token).toBe('');
    expect(status.error).toBeNull();
  });

  it('setEnabled(true) gera token, sobe o servidor e persiste nas settings', async () => {
    const store = makeStore();
    const host = makeHost(store);
    const port = await freePort();
    await host.setPort(port);

    const statuses: GatewayStatus[] = [];
    host.onStateChanged((status) => statuses.push(status));

    const status = await host.setEnabled(true);
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(true);
    expect(status.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses[statuses.length - 1]?.running).toBe(true);

    // Persistência: settings.json guarda enabled/port/token.
    const persisted = JSON.parse(
      readFileSync(path.join(store.dir, 'settings.json'), 'utf8'),
    ) as { gateway?: { enabled?: boolean; port?: number; token?: string } };
    expect(persisted.gateway?.enabled).toBe(true);
    expect(persisted.gateway?.port).toBe(port);
    expect(persisted.gateway?.token).toBe(status.token);

    // HTTP real: health público; catálogo exige Bearer.
    expect(await get(`http://127.0.0.1:${port}/api/v1/health`)).toBe(200);
    expect(await get(`http://127.0.0.1:${port}/api/v1/catalog`)).toBe(401);
  });

  it('rotateToken troca o token e reinicia o servidor (token antigo vira 401)', async () => {
    const host = makeHost(makeStore());
    const port = await freePort();
    await host.setPort(port);
    const first = await host.setEnabled(true);
    const second = await host.rotateToken();

    expect(second.token).not.toBe(first.token);
    expect(second.running).toBe(true);
    expect(second.port).toBe(port);
    expect(await get(`http://127.0.0.1:${port}/api/v1/info`)).toBe(401);
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/info`, {
      headers: { Authorization: `Bearer ${second.token}` },
    });
    expect(res.status).toBe(200);
  });

  it('setPort reinicia na nova porta; porta inválida lança', async () => {
    const host = makeHost(makeStore());
    const portA = await freePort();
    const portB = await freePort();
    await host.setPort(portA);
    await host.setEnabled(true);
    expect(await get(`http://127.0.0.1:${portA}/api/v1/health`)).toBe(200);

    const moved = await host.setPort(portB);
    expect(moved.port).toBe(portB);
    expect(moved.running).toBe(true);
    expect(await get(`http://127.0.0.1:${portB}/api/v1/health`)).toBe(200);

    await expect(host.setPort(0)).rejects.toThrow(/Porta inválida/);
    await expect(host.setPort(1.5)).rejects.toThrow(/Porta inválida/);
    expect(host.getStatus().port).toBe(portB);
  });

  it('setEnabled(false) derruba o servidor; restore() religa a configuração persistida', async () => {
    const store = makeStore();
    const host = makeHost(store);
    const port = await freePort();
    await host.setPort(port);
    await host.setEnabled(true);
    expect(await get(`http://127.0.0.1:${port}/api/v1/health`)).toBe(200);

    const off = await host.setEnabled(false);
    expect(off.enabled).toBe(false);
    expect(off.running).toBe(false);
    await expect(get(`http://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();

    // Religa (persiste enabled=true) e simula o boot seguinte: um host novo
    // sobre o mesmo store restaura o servidor com a mesma configuração.
    await host.setEnabled(true);
    await host.dispose(); // libera a porta para o "boot seguinte"
    const restored = makeHost(store);
    await restored.restore();
    const status = restored.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(true);
    expect(status.token).toBe(off.token);
    expect(await get(`http://127.0.0.1:${port}/api/v1/health`)).toBe(200);
  });
});