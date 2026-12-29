import { IPTV_API_GLOBAL_KEY, type IptvBridgeApi } from '@m3udeck/contracts';
import { createMockBridge, type MockOptions } from './mock.js';

declare global {
  interface Window {
    [IPTV_API_GLOBAL_KEY]?: IptvBridgeApi;
  }
}

let fallbackBridge: IptvBridgeApi | null = null;

/**
 * Camada cliente única: usa `window.iptvApi` (exposto pelo preload do Electron)
 * quando disponível; caso contrário, fornece o mock tipado completo.
 */
export function getBridge(options?: MockOptions): IptvBridgeApi {
  const api = window[IPTV_API_GLOBAL_KEY];
  if (api) return api;
  if (!fallbackBridge) fallbackBridge = createMockBridge(options);
  return fallbackBridge;
}

/** Usado pelos testes para voltar ao estado inicial entre casos. */
export function resetBridgeForTests(): void {
  fallbackBridge = null;
  delete window[IPTV_API_GLOBAL_KEY];
}