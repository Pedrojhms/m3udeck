import { BrowserWindow } from 'electron';
import type { PlayerViewportBounds } from '@iptv/contracts';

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
  destroy(): void;
}

export class ElectronViewportHost implements ViewportHost {
  private win: BrowserWindow | null = null;
  private hwnd = 0;
  private lastBounds: PlayerViewportBounds | null = null;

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
        backgroundColor: '#000000',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      this.win.on('closed', () => {
        this.win = null;
      });
      const handle = this.win.getNativeWindowHandle();
      this.hwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE()) : handle.readUInt32LE();
      this.applyBounds();
    }
    return this.hwnd;
  }

  setBounds(bounds: PlayerViewportBounds): void {
    this.lastBounds = { ...bounds };
    this.applyBounds();
  }

  private applyBounds(): void {
    const bounds = this.lastBounds;
    if (bounds === null || this.win === null || this.win.isDestroyed()) return;
    const parent = this.getParent();
    const origin =
      parent !== null && !parent.isDestroyed() ? parent.getContentBounds() : { x: 0, y: 0 };
    this.win.setBounds({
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

  destroy(): void {
    this.win?.destroy();
    this.win = null;
  }
}