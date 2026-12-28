import { BrowserWindow } from 'electron';
import type { PlayerViewportBounds } from '@iptv/contracts';

/**
 * Viewport dedicada do vídeo (ADR-001): janela filha sem moldura que o mpv
 * preenche via `--wid=<HWND>`. A UI React posiciona/redimensiona esta janela
 * enviando `PlayerViewportBounds` por IPC (`PLAYER_SET_VIEWPORT`).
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

  ensure(): number {
    if (this.win === null || this.win.isDestroyed()) {
      this.win = new BrowserWindow({
        width: 640,
        height: 360,
        show: false,
        frame: false,
        backgroundColor: '#000000',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      this.win.on('closed', () => {
        this.win = null;
      });
      const handle = this.win.getNativeWindowHandle();
      this.hwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE()) : handle.readUInt32LE();
    }
    return this.hwnd;
  }

  setBounds(bounds: PlayerViewportBounds): void {
    if (this.win === null || this.win.isDestroyed()) return;
    this.win.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
    if (bounds.visible) {
      this.win.show();
    } else {
      this.win.hide();
    }
  }

  destroy(): void {
    this.win?.destroy();
    this.win = null;
  }
}