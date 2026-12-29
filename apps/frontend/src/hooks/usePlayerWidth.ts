import { useCallback, useState } from 'react';

/** Chave de persistência da largura da coluna do player. */
export const PLAYER_WIDTH_STORAGE_KEY = '***';
/** Limites seguros da coluna do player (px). */
export const PLAYER_WIDTH_MIN = 320;
export const PLAYER_WIDTH_MAX = 720;
/** Largura inicial confortável em telas largas (spec: 420–460px). */
export const PLAYER_WIDTH_DEFAULT = 440;

/** Aplica os limites min/max seguros a um valor de largura. */
export function clampPlayerWidth(value: number, max: number = PLAYER_WIDTH_MAX): number {
  if (!Number.isFinite(value)) return PLAYER_WIDTH_DEFAULT;
  return Math.min(Math.max(value, PLAYER_WIDTH_MIN), Math.max(max, PLAYER_WIDTH_MIN));
}

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY);
    if (raw == null) return PLAYER_WIDTH_DEFAULT;
    return clampPlayerWidth(Number(raw));
  } catch {
    return PLAYER_WIDTH_DEFAULT;
  }
}

/**
 * Largura da coluna do player: `previewWidth` aplica a largura durante o
 * arraste do divisor sem persistir; `commitWidth` consolida no release e
 * persiste em localStorage com os limites min/max seguros.
 */
export function usePlayerWidth(): {
  width: number;
  previewWidth: (value: number) => void;
  commitWidth: (value: number) => void;
} {
  const [width, setWidth] = useState(readStoredWidth);

  const previewWidth = useCallback((value: number) => {
    setWidth(clampPlayerWidth(value));
  }, []);

  const commitWidth = useCallback((value: number) => {
    const clamped = clampPlayerWidth(value);
    setWidth(clamped);
    try {
      window.localStorage.setItem(PLAYER_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // Storage indisponível: a largura ainda vale para a sessão atual.
    }
  }, []);

  return { width, previewWidth, commitWidth };
}