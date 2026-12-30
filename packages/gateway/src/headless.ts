#!/usr/bin/env node
/**
 * Entry standalone do gateway (ADR-004 §2): sobe o gateway/BFF sem Electron,
 * com o mesmo core (@m3udeck/core). Configuração por ambiente:
 *
 *   M3UDECK_DATA_DIR       diretório de dados (cache SQLite/FTS5)
 *                          — default: ~/.m3udeck-gateway
 *   M3UDECK_GATEWAY_PORT   porta HTTP (default 8787)
 *   M3UDECK_GATEWAY_HOST   bind (default 0.0.0.0 — LAN consciente)
 *   M3UDECK_GATEWAY_TOKEN  token Bearer; quando ausente, é carregado do
 *                          arquivo persistido em dataDir (gateway-token) ou
 *                          gerado e impresso UMA vez no startup
 *   M3UDECK_VERSION        versão exibida em GET /api/v1/info
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CatalogService,
  PlaylistService,
  Store,
  SyncService,
  type RemoteStreamOpener,
} from '@m3udeck/core';
import { createGateway } from './server.js';
import { loadOrGenerateToken } from './headless-token.js';

const USER_AGENT = 'M3UDeck/0.2';

/**
 * Opener fetch para fontes remotas no modo headless (sem Electron) — mesma
 * semântica do opener de produção do Desktop: totalBytes só quando o corpo
 * não está comprimido e há Content-Length válido.
 */
const fetchOpener: RemoteStreamOpener = {
  async openRemoteStream(location: string, signal: AbortSignal) {
    const response = await fetch(location, {
      redirect: 'follow',
      signal,
      headers: { 'user-agent': USER_AGENT },
    });
    if (!response.ok) {
      throw new Error(`Falha no download (${response.status} ${response.statusText}): ${location}`);
    }
    const contentEncoding = response.headers.get('content-encoding');
    const uncompressed = contentEncoding === null || contentEncoding === 'identity';
    const contentLength = response.headers.get('content-length');
    const parsedLength = contentLength !== null ? Number(contentLength) : Number.NaN;
    const totalBytes =
      uncompressed && Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : undefined;
    const body: AsyncIterable<Uint8Array> =
      response.body !== null
        ? (response.body as unknown as AsyncIterable<Uint8Array>)
        : (async function* empty() {})();
    return { body, totalBytes };
  },
};

function readPort(): number {
  const raw = process.env.M3UDECK_GATEWAY_PORT;
  if (raw === undefined || raw === '') return 8787;
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`M3UDECK_GATEWAY_PORT inválido: ${raw}`);
  }
  return port;
}

async function main(): Promise<void> {
  const dataDir =
    process.env.M3UDECK_DATA_DIR !== undefined && process.env.M3UDECK_DATA_DIR !== ''
      ? process.env.M3UDECK_DATA_DIR
      : join(homedir(), '.m3udeck-gateway');
  mkdirSync(dataDir, { recursive: true });

  const port = readPort();
  const host = process.env.M3UDECK_GATEWAY_HOST ?? '0.0.0.0';
  const version = process.env.M3UDECK_VERSION ?? '0.2.0-headless';

  let token = process.env.M3UDECK_GATEWAY_TOKEN;
  let generatedToken = false;
  if (token === undefined || token === '') {
    // Nitpick #1: sem persistência, cada restart gerava token novo e o
    // pareamento quebrava — o token agora vive em dataDir/gateway-token.
    const persisted = loadOrGenerateToken(dataDir);
    token = persisted.token;
    generatedToken = persisted.generated;
  }

  const store = new Store(dataDir);
  const sync = new SyncService(store, fetchOpener);
  const playlists = new PlaylistService(store, sync);
  const catalog = new CatalogService(store);
  const server = createGateway({ playlists, catalog, store, token, port, host, version });

  const actualPort = await server.listen();
  console.log(`[gateway] M3UDeck gateway em http://${host}:${actualPort} (dados: ${dataDir})`);
  if (generatedToken && token !== undefined) {
    console.log(`[gateway] Token Bearer gerado (impresso uma vez): ${token}`);
  }

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.log(`[gateway] ${signal} recebido, encerrando…`);
    void server
      .close()
      .catch((error: unknown) => {
        console.error('[gateway] erro ao encerrar:', error instanceof Error ? error.message : error);
      })
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error('[gateway] falha no startup:', error instanceof Error ? error.message : error);
  process.exit(1);
});