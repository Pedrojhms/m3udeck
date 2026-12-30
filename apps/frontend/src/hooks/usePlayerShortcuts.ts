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
  /**
   * Opcional: sair da tela cheia a partir de outra janela (a Overlay nunca
   * está em tela cheia ela mesma). Quando presente, Esc sempre o dispara;
   * sem ele, Esc só age com o stage da janela principal em tela cheia.
   */
  onExitFullscreen?: () => void;
}

/**
 * Atalhos de teclado globais da reprodução:
 * - Espaço: pausa/retoma a mídia ativa;
 * - F: alterna tela cheia (sair é sempre possível; entrar exige mídia ativa);
 * - M: alterna mudo;
 * - ←/→: retrocede/avança 10s (quando seekable);
 * - ↑/↓: volume ±5%;
 * - T: alterna o Modo Teatro.
 *
 * Nunca dispara com foco em input/textarea/select/editável (busca do catálogo,
 * input de caminho do mpv) nem com Ctrl/Cmd/Alt pressionados (atalhos nativos).
 *
 * O listener roda em fase de captura: com mídia ativa o Espaço é consumido
 * antes da linha do catálogo (role="button") e dos botões da linha, que sem
 * isso o tratariam como "selecionar" com stopPropagation — o fluxo teclado
 * Enter (reproduz) → Espaço (pausa) precisa funcionar com o foco na linha.
 *
 * Troca consciente: com mídia ativa o Espaço é sempre pausa/retoma e não
 * ativa mais nenhum botão focado (nem na tela de Playlists, nem no botão
 * Teatro) — é o preço do atalho global; sem mídia ativa o Espaço volta a
 * funcionar como ativação normal de botões/linhas.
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

      // O divisor focado (role="separator") trata as próprias setas no handler
      // React; este listener roda em fase de captura (antes dele), então as
      // setas do separador são ignoradas aqui para não buscar ±10s no vídeo.
      if (
        (key === 'ArrowLeft' || key === 'ArrowRight') &&
        event.target instanceof HTMLElement &&
        event.target.closest('[role="separator"]') != null
      ) {
        return;
      }

      // Modo Teatro não exige mídia ativa: dá para preparar a área antes de dar play.
      if (key === 't' || key === 'T') {
        event.preventDefault();
        actions.onToggleTheater();
        return;
      }

      // F: sair da tela cheia é sempre possível (inclusive com mídia idle
      // após Parar — o botão de sair do HUD permanece habilitado); entrar
      // exige mídia ativa, mesma regra do botão de tela cheia do painel.
      if (key === 'f' || key === 'F') {
        if (!mediaActive(state) && document.fullscreenElement == null) return;
        event.preventDefault();
        actions.onToggleFullscreen();
        return;
      }

      // Esc: sair da tela cheia. Na janela Overlay (que nunca está em tela
      // cheia ela mesma) o app injeta onExitFullscreen — Esc sempre envia o
      // comando à janela principal. Na janela principal vale a guarda
      // tradicional: só age com o stage em tela cheia.
      if (key === 'Escape') {
        // Com o menu de faixas aberto, o Esc fecha apenas o menu — o listener
        // do menu (document, fase de bolha) cuida do fechamento; o atalho
        // global não pode sair da tela cheia junto (N3 rodada 1).
        if (document.querySelector('[role="menu"]') != null) return;
        if (actions.onExitFullscreen != null) {
          event.preventDefault();
          actions.onExitFullscreen();
          return;
        }
        if (document.fullscreenElement == null) return;
        event.preventDefault();
        actions.onToggleFullscreen();
        return;
      }

      if (!mediaActive(state)) return;

      if (key === ' ' || key === 'Spacebar') {
        event.preventDefault();
        // stopPropagation impede que a linha/botão focado trate o Espaço como
        // ativação própria (selecionar/tocar) enquanto a mídia está ativa.
        event.stopPropagation();
        void (state != null && state.status === 'paused'
          ? bridge.player.resume()
          : bridge.player.pause());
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
        // Dentro da lista do catálogo as setas pertencem à rolagem pelo teclado.
        if (event.target instanceof HTMLElement && event.target.closest('.catalog-scroll')) return;
        event.preventDefault();
        const current = state != null ? state.volume : 80;
        const delta = key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP;
        void bridge.player.setVolume(Math.min(100, Math.max(0, current + delta)));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [bridge, state, actions]);
}
