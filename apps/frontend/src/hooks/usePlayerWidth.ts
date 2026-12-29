import { useCallback, useEffect, useState } from 'react';

/** Chave de persistência da largura da coluna do player. */
export const PLAYER_WIDTH_STORAGE_KEY = ['m3udeck', 'playerWidth'].join('.');
/** Limites seguros da coluna do player (px). */
export const PLAYER_WIDTH_MIN = 320;
export const PLAYER_WIDTH_MAX = 720;
/** Largura inicial confortável em telas largas (spec: 420–460px). */
export const PLAYER_WIDTH_DEFAULT = 440;
/** Colunas fixas do grid: sidebar + divisor (px). */
const SIDEBAR_WIDTH = 220;
const HANDLE_WIDTH = 6;
/** Largura mínima do catálogo (px): a coluna 1fr nunca pode colapsar. */
const CATALOG_MIN_WIDTH = 320;

/**
 * Máximo efetivo da coluna do player: nunca acima de 720 e nunca sufocando o
 * catálogo abaixo de CATALOG_MIN_WIDTH. O grid é `220px 1fr 6px ${width}px` e
 * a janela aceita minWidth 940 (apps/backend/src/main.ts): com máximo fixo em
 * 720 o total ficaria em 946px, estourando a janela mínima e colapsando o
 * catálogo a 0px.
 */
export function effectiveMaxWidth(): number {
  const available = window.innerWidth - SIDEBAR_WIDTH - HANDLE_WIDTH - CATALOG_MIN_WIDTH;
  return Math.max(PLAYER_WIDTH_MIN, Math.min(PLAYER_WIDTH_MAX, available));
}

/** Aplica os limites min/max seguros a um valor de largura. */
export function clampPlayerWidth(value: number, max: number = effectiveMaxWidth()): number {
  if (!Number.isFinite(value)) return PLAYER_WIDTH_DEFAULT;
  return Math.min(Math.max(value, PLAYER_WIDTH_MIN), Math.max(max, PLAYER_WIDTH_MIN));
}

function readStoredWidth(): number {
  try {
    const raw = window.localStorage.getItem(PLAYER_WIDTH_STORAGE_KEY);
    if (raw == null) return clampPlayerWidth(PLAYER_WIDTH_DEFAULT);
    return clampPlayerWidth(Number(raw));
  } catch {
    return clampPlayerWidth(PLAYER_WIDTH_DEFAULT);
  }
}

/**
 * Largura da coluna do player: `previewWidth` aplica a largura durante o
 * arraste do divisor sem persistir; `commitWidth` consolida no release e
 * persiste em localStorage com os limites min/max seguros. O máximo efetivo
 * é recalculado no resize da janela: a largura persistida não é tocada (é
 * recarregada na próxima sessão) — no resize a largura ao vivo é apenas
 * contida, sem reexpandir até o próximo arraste/sessão.
 */
export function usePlayerWidth(): {
  width: number;
  /** Máximo efetivo atual (recalculado no resize; usado em aria-valuemax). */
  maxWidth: number;
  previewWidth: (value: number) => void;
  commitWidth: (value: number) => void;
} {
  const [width, setWidth] = useState(readStoredWidth);
  const [maxWidth, setMaxWidth] = useState(effectiveMaxWidth);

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

  useEffect(() => {
    const onResize = (): void => {
      setMaxWidth(effectiveMaxWidth());
      setWidth((current) => {
        const clamped = clampPlayerWidth(current);
        return clamped === current ? current : clamped;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return { width, maxWidth, previewWidth, commitWidth };
}
