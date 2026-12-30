import type { RemoteStreamOpener } from '../../src/sync.js';

/**
 * Opener remoto de teste baseado em `fetch` — o Core em si não conhece HTTP
 * (ADR-004 §1); só os testes tocam rede, contra servidores locais. Replica o
 * contrato de produção (apps/backend/src/remote-stream.ts): não-OK vira
 * `Falha no download (<status> <statusText>): <location>` e `totalBytes` só é
 * conhecido quando há Content-Length sem compressão.
 */
export function createFetchOpener(userAgent = 'iptv-core-test/0.1'): RemoteStreamOpener {
  return {
    async openRemoteStream(location: string, signal: AbortSignal) {
      const response = await fetch(location, {
        redirect: 'follow',
        signal,
        headers: { 'user-agent': userAgent },
      });
      if (!response.ok) {
        throw new Error(`Falha no download (${response.status} ${response.statusText}): ${location}`);
      }
      const contentEncoding = response.headers.get('content-encoding');
      const uncompressed = contentEncoding === null || contentEncoding === 'identity';
      const contentLength = response.headers.get('content-length');
      const parsedLength = contentLength !== null ? Number(contentLength) : Number.NaN;
      const totalBytes =
        uncompressed && Number.isFinite(parsedLength) && parsedLength > 0
          ? parsedLength
          : undefined;
      // `response.body` é ReadableStream (web) — async-iterável em runtime.
      // Corpo nulo (resposta 204/HEAD-like) vira stream vazio, como no opener
      // de produção (apps/backend/src/remote-stream.ts).
      const body: AsyncIterable<Uint8Array> =
        response.body !== null
          ? (response.body as unknown as AsyncIterable<Uint8Array>)
          : (async function* empty() {})();
      return { body, totalBytes };
    },
  };
}
