import { describe, expect, it, vi } from 'vitest';
import type { Store } from '@m3udeck/core';

/**
 * N10 da review: quando o import dinâmico do módulo do gateway falha, o erro
 * precisa preencher lastError (a UI de falha aparece) — em setEnabled e no
 * restore do boot — em vez de virar promise rejeitada sem tratamento. A
 * factory do mock lança na avaliação do módulo.
 */

const state = vi.hoisted(() => ({ imported: 0 }));

vi.mock('@m3udeck/gateway', () => {
  state.imported += 1;
  // Lançar DENTRO da factory seria embrulhado pelo Vitest ("error when
  // mocking a module"); o getter lança quando o destructuring do import
  // dinâmico acessa a propriedade — o erro chega intacto ao catch de start().
  return {
    get createGateway() {
      throw new Error('falha-no-import');
    },
  };
});

import { GatewayHost } from './gateway-host.js';

function makeStore(gateway?: { enabled: boolean; port: number; token: string }): Store {
  return {
    loadSettings: () => (gateway === undefined ? {} : { gateway }),
    saveSettings: () => undefined,
  } as unknown as Store;
}

function makeHost(gateway?: { enabled: boolean; port: number; token: string }): GatewayHost {
  return new GatewayHost({
    store: makeStore(gateway),
    playlists: {} as never,
    catalog: {} as never,
    version: '9.9.9-test',
    host: '127.0.0.1',
  });
}

// N-a1: sem beforeEach zerando `imported` — contador monotônico. A factory do
// mock roda no load do arquivo; com import estático no topo de gateway-host.ts,
// imported já nasce 1 e a asserção toBe(0) do primeiro teste detecta a
// regressão sem depender da ordem dos testes.

describe('gateway-host: falha de import preenche lastError (N10)', () => {
  it('boot com gateway desligado não importa o módulo nem registra erro', () => {
    const host = makeHost();
    expect(host.getStatus().enabled).toBe(false);
    expect(host.getStatus().error).toBeNull();
    expect(state.imported).toBe(0);
  });

  it('setEnabled(true) com import falho registra error e não liga o servidor', async () => {
    const host = makeHost();
    const status = await host.setEnabled(true);
    expect(status.enabled).toBe(true);
    expect(status.running).toBe(false);
    expect(status.error).toMatch(/falha-no-import/);
    expect(state.imported).toBe(1);
  });

  it('restore no boot não rejeita e registra o erro de import', async () => {
    const host = makeHost({ enabled: true, port: 8787, token: 't' });
    await expect(host.restore()).resolves.toBeUndefined();
    expect(host.getStatus().running).toBe(false);
    expect(host.getStatus().error).toMatch(/falha-no-import/);
  });
});