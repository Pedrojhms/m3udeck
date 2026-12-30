import type { NetworkInterfaceInfo } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@m3udeck/core';

/**
 * Nitpicks #7 e #8 da review do M6: o Express só é carregado no enable
 * (import dinâmico do módulo do gateway) e a URL de pareamento LAN prefere
 * interface física/privada a virtual (vEthernet/WSL). O módulo do gateway é
 * mockado aqui para observar quando o host realmente o importa.
 */

type Interfaces = Record<string, NetworkInterfaceInfo[]>;

const state = vi.hoisted(() => ({
  interfaces: {} as Interfaces,
  calls: [] as unknown[],
  /** Quantas vezes o módulo @m3udeck/gateway foi AVALIADO (factory do mock). */
  imported: 0,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, networkInterfaces: () => state.interfaces };
});

vi.mock('@m3udeck/gateway', () => {
  // B1: a contagem aqui mede a AVALIAÇÃO do módulo (o que um import estático
  // no topo de gateway-host.ts dispararia no load do arquivo de teste) — não
  // só createGateway(). Com import estático, imported já nasce 1 e o teste
  // falha.
  state.imported += 1;
  return {
    createGateway: (options: unknown) => {
      state.calls.push(options);
      return {
        listen: async () => 8787,
        close: async () => undefined,
      };
    },
  };
});

import { GatewayHost } from './gateway-host.js';

function makeStoreStub(gateway?: { enabled: boolean; port: number; token: string }): Store {
  return {
    loadSettings: () => (gateway === undefined ? {} : { gateway }),
    saveSettings: () => undefined,
  } as unknown as Store;
}

function makeHost(enabled = false): GatewayHost {
  return new GatewayHost({
    store: makeStoreStub(enabled ? { enabled: true, port: 8787, token: 't' } : undefined),
    playlists: {} as never,
    catalog: {} as never,
    version: '9.9.9-test',
    host: '127.0.0.1',
  });
}

function iface(address: string, internal = false): NetworkInterfaceInfo {
  return { address, internal, family: 'IPv4' } as NetworkInterfaceInfo;
}

beforeEach(() => {
  state.calls.length = 0;
  // N-a1: `imported` NÃO é zerado aqui — contador monotônico. A factory do
  // mock roda no load do arquivo (antes de qualquer teste); com import
  // estático no topo de gateway-host.ts, imported já nasce 1 e a asserção
  // toBe(0) do teste "boot desligado" detecta a regressão sem depender da
  // ordem dos testes.
  state.interfaces = {};
});

describe('gateway-host: Express lazy (nitpick #8)', () => {
  it('boot com gateway desligado não importa o módulo do gateway', () => {
    const host = makeHost(false);
    expect(host.getStatus().enabled).toBe(false);
    expect(host.getStatus().running).toBe(false);
    expect(state.calls).toHaveLength(0);
    // B1: o módulo nunca foi avaliado — nenhum import estático no topo.
    expect(state.imported).toBe(0);
  });

  it('o módulo (e o Express) só é carregado no primeiro enable', async () => {
    const host = makeHost(false);
    const status = await host.setEnabled(true);
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(true);
    expect(state.calls).toHaveLength(1);
    // B1: exatamente UMA avaliação do módulo no primeiro enable.
    expect(state.imported).toBe(1);
    // Enable repetido não reimporta nem recria o servidor.
    await host.setEnabled(true);
    expect(state.calls).toHaveLength(1);
    expect(state.imported).toBe(1);
    await host.dispose();
  });

  it('gateway salvo como ligado é restaurado no boot (importa o módulo)', async () => {
    const host = makeHost(true);
    await host.restore();
    expect(host.getStatus().running).toBe(true);
    expect(state.calls).toHaveLength(1);
    await host.dispose();
  });
});

describe('gateway-host: lanUrl prefere interface física/privada (nitpick #7)', () => {
  it('interface virtual (vEthernet/WSL) não vence a física privada', () => {
    state.interfaces = {
      'vEthernet (WSL)': [iface('172.29.16.1')],
      Ethernet: [iface('192.168.1.10')],
    };
    const host = makeHost();
    expect(host.getStatus().url).toBe('http://192.168.1.10:8787');
  });

  it('privada vence pública na mesma interface física', () => {
    state.interfaces = {
      Ethernet: [iface('203.0.113.5')],
      'Ethernet 2': [iface('10.0.0.5')],
    };
    const host = makeHost();
    expect(host.getStatus().url).toBe('http://10.0.0.5:8787');
  });

  it('sem interface física, a virtual é usada como fallback', () => {
    state.interfaces = {
      'vEthernet (WSL)': [iface('172.29.16.1')],
      Loopback: [iface('127.0.0.1')],
    };
    const host = makeHost();
    expect(host.getStatus().url).toBe('http://172.29.16.1:8787');
  });

  it('sem nenhum IPv4 não-interno, url é null', () => {
    state.interfaces = {
      Loopback: [iface('127.0.0.1', true)],
    };
    const host = makeHost();
    expect(host.getStatus().url).toBeNull();
  });
});