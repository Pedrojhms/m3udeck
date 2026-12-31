import { BrowserWindow } from 'electron';
import type { PlayerStatus } from '@m3udeck/contracts';

/**
 * Overlay HUD do player (card PLAYER-OVERLAY-BE): janela filha da viewport
 * do mpv, transparente e sem moldura, que carrega a rota leve do mesmo
 * bundle React/Vite (`?view=overlay`) com o mesmo `preload.cjs` da janela
 * principal e recebe os broadcasts de `PLAYER_STATE_CHANGED` (a janela tem
 * página, então o broadcast existente em `main.ts` a inclui sem mudança).
 *
 * Cadeia: Main ← Viewport (mpv --wid) ← Overlay. A Overlay espelha os
 * bounds da viewport (janela, Modo Teatro e tela cheia) e fica no topo dela
 * nos eventos de tela cheia/resize/move.
 *
 * RAM lazy: a janela só existe com mídia ativa — `applyStatus` cria em
 * estados de reprodução e destrói em `idle`/`missing_binary` (stop, fim de
 * arquivo, dispose), sem custo fixo de memória com nada tocando.
 */

/** Status do motor em que há mídia ativa (HUD existe). */
const MEDIA_ACTIVE_STATUSES: readonly PlayerStatus[] = [
  'loading',
  'buffering',
  'playing',
  'paused',
  'ended',
  'error',
];

/** `true` quando o status mantém a mídia ativa (a Overlay deve existir). */
export function isMediaActiveStatus(status: PlayerStatus): boolean {
  return MEDIA_ACTIVE_STATUSES.includes(status);
}

export interface OverlayHostDeps {
  /** Janela da viewport (mpv --wid): a Overlay é filha dela. */
  getParent: () => BrowserWindow | null;
  /** Caminho do `preload.cjs` compartilhado com a janela principal. */
  preloadPath: string;
  /** Carrega a rota leve do bundle (`?view=overlay`) na janela criada. */
  loadOverlay: (win: BrowserWindow) => Promise<void>;
}

export interface OverlayHost {
  /**
   * Cria a janela se necessário (exige a viewport). Idempotente: janela
   * viva é reutilizada. Retorna a janela ou `null` sem viewport pai.
   */
  ensure(): BrowserWindow | null;
  /** Liga/desliga a Overlay pelo status do motor (cria em mídia ativa). */
  applyStatus(status: PlayerStatus): void;
  /**
   * Re-dispara a criação quando a viewport pai é criada DEPOIS do primeiro
   * `loading` (N4): só tem efeito com mídia ativa — o HUD nasce no primeiro
   * frame em vez de esperar o próximo emit (até ~5 s de connect).
   */
  notifyParentReady(): void;
  /** Janela atual, ou `null` se não criada/destruída. */
  getWindow(): BrowserWindow | null;
  /** Destrói a janela e desassina os eventos da viewport (libera RAM). */
  destroy(): void;
}

interface ParentListeners {
  /** Janela pai onde os listeners foram registrados (N2: off usa esta ref). */
  parent: BrowserWindow;
  move: () => void;
  resize: () => void;
  enterFullScreen: () => void;
  leaveFullScreen: () => void;
  show: () => void;
  hide: () => void;
  closed: () => void;
}

/**
 * Host da janela Overlay. Espelha a viewport: bounds (move/resize/tela
 * cheia), visibilidade (show/hide da viewport) e ciclo de vida (a viewport
 * destruída leva a Overlay junto).
 */
export class ElectronOverlayHost implements OverlayHost {
  private win: BrowserWindow | null = null;
  private parentListeners: ParentListeners | null = null;
  private mediaActive = false;

  constructor(private readonly deps: OverlayHostDeps) {}

  ensure(): BrowserWindow | null {
    if (this.win !== null && !this.win.isDestroyed()) return this.win;
    const parent = this.deps.getParent();
    if (parent === null || parent.isDestroyed()) return null;
    // nasce exatamente sobre a viewport (bounds atuais da janela pai)
    const bounds = parent.getBounds();
    this.win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      show: false,
      frame: false,
      parent,
      transparent: true,
      hasShadow: false,
      skipTaskbar: true,
      // B6 (hotfix v0.3.1): janela puramente espelho — o usuário não pode
      // arrastar nem redimensionar o HUD separadamente do vídeo. No Windows
      // o default resizable:true cria uma borda invisível que permite
      // puxar a Overlay fora dos bounds da viewport (janela, Modo Teatro,
      // Tela Cheia).
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // focável: cliques no HUD dão foco à janela e os atalhos
      // (Espaço/F/M/←/→/↑/↓/T/Esc) chegam à view Overlay.
      focusable: true,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const win = this.win;
    win.on('closed', () => {
      // N1: só limpa o estado se o evento pertence a ESTA janela — após
      // destroy() + recriação rápida, um `closed` atrasado não órfã a nova.
      if (this.win !== win) return;
      this.win = null;
      this.detachParentListeners();
    });
    this.attachParentListeners();
    // conteúdo: rota leve do mesmo bundle, mesmo preload sandboxed.
    // Mostra só depois do load e somente se a mídia segue ativa e a
    // viewport está visível (a viewport esconda a si mesma via hide()).
    void this.deps
      .loadOverlay(this.win)
      .then(() => {
        const win = this.win;
        const currentParent = this.deps.getParent();
        if (win === null || win.isDestroyed()) return;
        if (
          this.mediaActive &&
          currentParent !== null &&
          !currentParent.isDestroyed() &&
          currentParent.isVisible()
        ) {
          win.showInactive();
        }
      })
      .catch(() => {
        // frontend ainda não buildado: janela fica em branco, sem crash
      });
    return this.win;
  }

  applyStatus(status: PlayerStatus): void {
    if (isMediaActiveStatus(status)) {
      this.mediaActive = true;
      this.ensure();
      return;
    }
    // idle/missing_binary (stop, fim, dispose): libera a janela — sem
    // custo fixo de RAM com nada tocando.
    this.mediaActive = false;
    this.destroy();
  }

  notifyParentReady(): void {
    if (this.mediaActive) this.ensure();
  }

  getWindow(): BrowserWindow | null {
    return this.win !== null && !this.win.isDestroyed() ? this.win : null;
  }

  destroy(): void {
    this.detachParentListeners();
    this.win?.destroy();
    this.win = null;
  }

  /**
   * A viewport é quem se move/redimensiona/tela-cheia; a Overlay espelha.
   * Janela owned no Windows não segue a dona em todos os casos, então os
   * eventos da viewport são re-emitidos como sync de bounds + moveTop.
   * Registros explícitos por evento: o overload de BrowserWindow.on/off é
   * por nome literal e não aceita união de nomes (mesma armadilha do
   * viewport-host.ts).
   */
  private attachParentListeners(): void {
    this.detachParentListeners();
    const parent = this.deps.getParent();
    if (parent === null || parent.isDestroyed()) return;
    const syncAndRaise = (): void => {
      this.syncBounds();
      this.win?.moveTop();
    };
    const show = (): void => {
      if (this.mediaActive) this.win?.showInactive();
    };
    const hide = (): void => {
      this.win?.hide();
    };
    const closed = (): void => {
      // viewport destruída: a owned window morre junto; limpa o estado
      this.win = null;
      this.detachParentListeners();
    };
    parent.on('move', syncAndRaise);
    parent.on('resize', syncAndRaise);
    parent.on('enter-full-screen', syncAndRaise);
    parent.on('leave-full-screen', syncAndRaise);
    parent.on('show', show);
    parent.on('hide', hide);
    parent.on('closed', closed);
    this.parentListeners = {
      parent,
      move: syncAndRaise,
      resize: syncAndRaise,
      enterFullScreen: syncAndRaise,
      leaveFullScreen: syncAndRaise,
      show,
      hide,
      closed,
    };
  }

  private detachParentListeners(): void {
    const listeners = this.parentListeners;
    this.parentListeners = null;
    if (listeners === null) return;
    // N2: usa o parent GUARDADO no attach (padrão viewport-host.ts) — se a
    // viewport foi recriada, getParent() traria a janela errada e o off()
    // vazaria o listener antigo.
    const parent = listeners.parent;
    // a janela pai pode ter sido destruída entre attach e detach
    if (parent.isDestroyed()) return;
    parent.off('move', listeners.move);
    parent.off('resize', listeners.resize);
    parent.off('enter-full-screen', listeners.enterFullScreen);
    parent.off('leave-full-screen', listeners.leaveFullScreen);
    parent.off('show', listeners.show);
    parent.off('hide', listeners.hide);
    parent.off('closed', listeners.closed);
  }

  private syncBounds(): void {
    const win = this.win;
    const parent = this.deps.getParent();
    if (win === null || win.isDestroyed()) return;
    if (parent === null || parent.isDestroyed()) return;
    this.setBoundsSafely(win, parent.getBounds());
  }

  /**
   * Pegadinha do Electron no Windows (DPI != 100%): setBounds numa janela
   * `resizable: false` pode ser ignorado pelo sistema e a janela não
   * redimensiona. Abre a janela para resize, aplica os bounds e fecha de
   * novo em try/finally — para o usuário o window permanece
   * `resizable: false` o tempo todo.
   */
  private setBoundsSafely(
    win: BrowserWindow,
    bounds: { x: number; y: number; width: number; height: number },
  ): void {
    win.setResizable(true);
    try {
      win.setBounds(bounds);
    } finally {
      win.setResizable(false);
    }
  }
}