import type { RemoteStreamOpener } from '@m3udeck/core';

/**
 * Opener remoto de produção — implementação injetada no SyncService do Core
 * (ADR-004 §1: o Core não conhece rede nem HTTP). O redirect follow, o
 * user-agent fixo, o status não-OK (vira `Falha no download (<status>
 * <statusText>)`) e os headers content-encoding/content-length (regra de
 * totalBytes abaixo) são responsabilidade do opener; do Core fica apenas o
 * timeout POR chunk, via AbortSignal repassado a `fetch`.
 *
 * `totalBytes` só é conhecido quando o servidor anuncia Content-Length e o
 * corpo não está comprimido: o fetch descomprime o corpo, mas o
 * content-length permanece com o tamanho COMPRIMIDO — informá-lo como
 * totalBytes faria receivedBytes (descomprimido) exceder o total (~9,5× no
 * reproduce gzip). Sob compressão totalBytes fica undefined (barra
 * indeterminada).
 */
export function createRemoteStreamOpener(): RemoteStreamOpener {
  return {
    async openRemoteStream(location: string, signal: AbortSignal) {
      const response = await fetch(location, {
        redirect: 'follow',
        signal,
        headers: { 'user-agent': 'iptv-windows-player/0.1' },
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
      // Corpo nulo (resposta 204/HEAD-like) vira stream vazio — mesmo
      // comportamento do download antigo, que só iterava quando body != null.
      const body: AsyncIterable<Uint8Array> =
        response.body !== null
          ? (response.body as unknown as AsyncIterable<Uint8Array>)
          : (async function* empty() {})();
      return { body, totalBytes };
    },
  };
}
