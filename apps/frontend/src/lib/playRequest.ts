import type { MediaItem, PlayMediaRequest } from '@m3udeck/contracts';

/**
 * Monta a requisição de reprodução a partir de um item do catálogo.
 * Compartilhada entre o botão "Reproduzir" do player e a reprodução em
 * 1 ação (duplo clique / Enter / botão ▶ da linha).
 */
export function playRequestFor(item: MediaItem): PlayMediaRequest {
  const request: PlayMediaRequest = {
    itemId: item.id,
    title: item.title,
    streamUrl: item.streamUrl,
    category: item.category,
    headers: item.headers,
  };
  // Itens ao vivo não têm posição resumível: nunca enviar startPositionSec
  // (o motor interpretaria um start em canal live como DVR incorreto).
  if (item.category !== 'live' && item.lastPositionSec != null) {
    request.startPositionSec = item.lastPositionSec;
  }
  return request;
}
