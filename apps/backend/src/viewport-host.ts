import { BrowserWindow } from 'electron';
import type { PlayerViewportBounds } from '@m3udeck/contracts';

/**
 * Viewport dedicada do vídeo (ADR-001): janela filha sem moldura, fora da
 * barra de tarefas e sem foco, que o mpv preenche via `--wid=<HWND>`. A UI
 * React posiciona/redimensiona esta janela enviando `PlayerViewportBounds`
 * por IPC (`PLAYER_SET_VIEWPORT`); os bounds chegam em CSS pixels (DIPs)
 * relativos à área de conteúdo da janela principal e o Main converte para
 * coordenadas de tela. Os últimos bounds válidos são guardados e aplicados
 * assim que a janela existir (inclusive antes do primeiro play).
 */
export interface ViewportHost {
  /** Cria a janela se necessário e retorna o HWND nativo. */
  ensure(): number;
  setBounds(bounds: PlayerViewportBounds): void;
  /** Janela filha atual (para exclusão de broadcasts), ou null se não criada. */
  getWindow(): BrowserWindow | null;
  destroy(): void;
}

export class ElectronViewportHost implements ViewportHost {
  private win: BrowserWindow | null = null;
  private hwnd = 0;
  private lastBounds: PlayerViewportBounds | null = null;
  private parentListener: {
    parent: BrowserWindow;
    listener: () => void;
    fullscreenListener: () => void;
  } | null = null;

  constructor(private readonly getParent: () => BrowserWindow | null) {}

  ensure(): number {
    if (this.win === null || this.win.isDestroyed()) {
      const parent = this.getParent();
      this.win = new BrowserWindow({
        width: 640,
        height: 360,
        show: false,
        frame: false,
        ...(parent !== null && !parent.isDestroyed() ? { parent } : {}),
        skipTaskbar: true,
        focusable: false,
        // Fundo transparente: com backgroundColor opaco o compositor
        // DirectComposition do Chromium pinta por cima da swapchain DXGI do
        // mpv (--wid) e o usuário vê tela preta (bug t_62906c2a, validado ao
        // vivo em Electron 45 + mpv 0.42 + RTX 5070).
        transparent: true,
        hasShadow: false,
        // B6 (hotfix v0.3.1): janela puramente controlada pela UI — sem
        // borda de resize invisível (Windows) que permita puxar a viewport
        // separadamente do vídeo; bounds só mudam por IPC/eventos da pai.
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      this.win.on('closed', () => {
        this.win = null;
        this.detachParentListener();
      });
      const handle = this.win.getNativeWindowHandle();
      this.hwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE()) : handle.readUInt32LE();
      // Marco 5 (E): a janela filha nunca precisa de mouse — mouse e
      // duplo-clique atravessam ela e chegam à janela principal, onde a UI
      // trata os gestos (duplo clique = tela cheia). Sem isto, o mpv sob a
      // viewport engolia o primeiro clique.
      this.win.setIgnoreMouseEvents(true);
      this.attachParentListener();
      this.applyBounds();
      // Sem surface composited o mpv desenha num HWND invisível e o usuário
      // vê tela preta mesmo em `playing`: a janela nasce visível (inativa,
      // sem roubar foco) na posição da área de conteúdo da pai; a visibilidade
      // final fica com os bounds da UI (visible=false esconde de novo).
      if (this.lastBounds === null) {
        const parent = this.getParent();
        const origin =
          parent !== null && !parent.isDestroyed() ? parent.getContentBounds() : { x: 0, y: 0 };
        this.setBoundsSafely({
          x: origin.x,
          y: origin.y,
          width: 640,
          height: 360,
        });
      }
      this.win.showInactive();
    }
    return this.hwnd;
  }

  setBounds(bounds: PlayerViewportBounds): void {
    this.lastBounds = { ...bounds };
    this.applyBounds();
  }

  getWindow(): BrowserWindow | null {
    return this.win !== null && !this.win.isDestroyed() ? this.win : null;
  }

  /**
   * Janela owned no Windows não se move junto com a dona: sem esta
   * assinatura, o vídeo fica parado na posição antiga da tela quando o
   * usuário arrasta/redimensiona a janela principal.
   */
  private attachParentListener(): void {
    this.detachParentListener();
    const parent = this.getParent();
    if (parent === null || parent.isDestroyed()) return;
    const listener = (): void => this.applyBounds();
    // registros explícitos: o overload de BrowserWindow.on é por nome de
    // evento e não aceita a união de PARENT_EVENTS
    parent.on('move', listener);
    parent.on('resize', listener);
    parent.on('maximize', listener);
    parent.on('unmaximize', listener);
    parent.on('restore', listener);
    // Tela cheia (botão "Tela cheia" da UI ou Esc): o Electron emite
    // enter/leave-full-screen na janela dona; a filha precisa reaplicar os
    // bounds (a área de conteúdo mudou) e voltar ao topo — sem moveTop o
    // vídeo fica atrás da janela principal em tela cheia (t_62906c2a).
    const fullscreenListener = (): void => {
      this.applyBounds();
      if (this.lastBounds?.visible === true && this.win !== null && !this.win.isDestroyed()) {
        this.win.moveTop();
      }
    };
    parent.on('enter-full-screen', fullscreenListener);
    parent.on('leave-full-screen', fullscreenListener);
    this.parentListener = { parent, listener, fullscreenListener };
  }

  private detachParentListener(): void {
    if (this.parentListener === null) return;
    const { parent, listener, fullscreenListener } = this.parentListener;
    parent.off('move', listener);
    parent.off('resize', listener);
    parent.off('maximize', listener);
    parent.off('unmaximize', listener);
    parent.off('restore', listener);
    parent.off('enter-full-screen', fullscreenListener);
    parent.off('leave-full-screen', fullscreenListener);
    this.parentListener = null;
  }

  private applyBounds(): void {
    const bounds = this.lastBounds;
    if (bounds === null || this.win === null || this.win.isDestroyed()) return;
    const parent = this.getParent();
    const origin =
      parent !== null && !parent.isDestroyed() ? parent.getContentBounds() : { x: 0, y: 0 };
    this.setBoundsSafely({
      x: origin.x + Math.round(bounds.x),
      y: origin.y + Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
    if (bounds.visible) {
      this.win.showInactive();
    } else {
      this.win.hide();
    }
  }

  /**
   * Pegadinha do Electron no Windows (DPI != 100%): setBounds numa janela
   * `resizable: false` pode ser ignorado pelo sistema e a janela não
   * redimensiona. Abre a janela para resize, aplica os bounds e fecha de
   * novo em try/finally — para o usuário o window permanece
   * `resizable: false` o tempo todo.
   */
  private setBoundsSafely(bounds: { x: number; y: number; width: number; height: number }): void {
    const win = this.win;
    if (win === null || win.isDestroyed()) return;
    win.setResizable(true);
    try {
      win.setBounds(bounds);
    } finally {
      win.setResizable(false);
    }
  }

  destroy(): void {
    this.detachParentListener();
    this.win?.destroy();
    this.win = null;
  }
}