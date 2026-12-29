import { useEffect } from 'react';
import type { IptvBridgeApi, PlayerState } from '@m3udeck/contracts';

const SEEK_STEP_SEC = 10;
const VOLUME_STEP = 5;

/** Guarda obrigatória: nunca disparar com foco em input, textarea, select ou editável. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Espaço/Enter em botão, link ou linha com role="button" pertencem ao próprio
 * elemento (ativação nativa/KeyboardEvent do row); o atalho global não deve
 * sequestrar essas teclas nesse contexto.
 */
function isActivatableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest('button, a, [role="button"]') != null;
}

function mediaActive(state: PlayerState | null): boolean {
  return state != null && state.status !== 'idle' && state.status !== 'missing_binary';
}

/** Mesma regra do PlayerPanel: `seekable` é a verdade do contrato, com fallback por duração. */
function seekEnabled(state: PlayerState | null): boolean {
  if (state == null) return false;
  return state.seekable ?? (state.durationSec != null && state.durationSec > 0);
}

export interface PlayerShortcutActions {
  onToggleTheater: () => void;
  onToggleFullscreen: () => void;
}

/**
 * Atalhos de teclado globais da reprodução:
 * - Espaço: pausa/retoma a mídia ativa;
 * - F: alterna tela cheia (com mídia ativa);
 * - M: alterna mudo;
 * - ←/→: retrocede/avança 10s (quando seekable);
 * - ↑/↓: volume ±5%;
 * - T: alterna o Modo Teatro.
 *
 * Nunca dispara com foco em input/textarea/select/editável (busca do catálogo,
 * input de caminho do mpv) nem com Ctrl/Cmd/Alt pressionados (atalhos nativos).
 */
export function usePlayerShortcuts(
  bridge: IptvBridgeApi,
  state: PlayerState | null,
  actions: PlayerShortcutActions,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;

      const key = event.key;

      // Modo Teatro não exige mídia ativa: dá para preparar a área antes de dar play.
      if (key === 't' || key === 'T') {
        event.preventDefault();
        actions.onToggleTheater();
        return;
      }

      if (!mediaActive(state)) return;

      if (key === ' ' || key === 'Spacebar') {
        if (isActivatableTarget(event.target)) return;
        event.preventDefault();
        void (state != null && state.status === 'paused'
          ? bridge.player.resume()
          : bridge.player.pause());
        return;
      }
      if (key === 'f' || key === 'F') {
        event.preventDefault();
        actions.onToggleFullscreen();
        return;
      }
      if (key === 'm' || key === 'M') {
        event.preventDefault();
        void bridge.player.setMuted(!(state != null && state.muted));
        return;
      }
      if ((key === 'ArrowLeft' || key === 'ArrowRight') && seekEnabled(state)) {
        event.preventDefault();
        const delta = key === 'ArrowLeft' ? -SEEK_STEP_SEC : SEEK_STEP_SEC;
        void bridge.player.seek(delta, 'relative');
        return;
      }
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        event.preventDefault();
        const current = state != null ? state.volume : 80;
        const delta = key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP;
        void bridge.player.setVolume(Math.min(100, Math.max(0, current + delta)));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bridge, state, actions]);
}