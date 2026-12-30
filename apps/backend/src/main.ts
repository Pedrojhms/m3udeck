import { app, BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS } from '@m3udeck/contracts';
import {
  CatalogService,
  PlaylistService,
  Store,
  SyncService,
  isSqliteAvailable,
} from '@m3udeck/core';
import type { IpcDependencies } from './ipc.js';
import { registerIpcHandlers } from './ipc.js';
import { MpvPlayerEngine } from './player-engine.js';
import { electronPlaylistDialogs } from './playlist-dialogs.js';
import { createRemoteStreamOpener } from './remote-stream.js';
import { UpdateService } from './update.js';
import { ElectronViewportHost } from './viewport-host.js';
import type { ViewportHost } from './viewport-host.js';
import { ElectronOverlayHost } from './overlay-host.js';
import { GatewayHost } from './gateway-host.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

// Rebranding público (M4): nome do app M3UDeck. userData é fixado em
// %APPDATA%\M3UDeck para ser compartilhado entre NSIS e Portable
// (pré-lançamento: sem migração de dados legados). Precisa rodar antes de
// qualquer leitura de userData (createServices resolve o diretório do store).
app.setName('M3UDeck');
app.setPath('userData', path.join(app.getPath('appData'), 'M3UDeck'));

/** Ícone da janela: dev usa o repo; empacotado usa resources/icons via extraResources. */
function resolveWindowIcon(): string | undefined {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icons', 'icon.png')]
    : [path.resolve(moduleDir, '..', '..', '..', 'resources', 'icons', 'icon.png')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveStoreDir(): string {
  return path.join(app.getPath('userData'), 'iptv-data');
}

/** Diretórios onde procurar `bin/mpv/mpv.exe` (ADR-001: resources empacotado). */
function resolveResourcesDirs(): string[] {
  const dirs = new Set<string>();
  if (app.isPackaged) {
    dirs.add(process.resourcesPath);
  } else {
    // Em dev, o repositório raiz fica dois níveis acima de apps/backend.
    // No app empacotado esses dirs não existem e não devem entrar
    // (nitpick 16): só `resourcesPath` é válido quando empacotado.
    dirs.add(app.getAppPath());
    dirs.add(path.resolve(moduleDir, '..', '..', '..'));
  }
  return [...dirs];
}

/** Diretório de logs do app: um `--log-file` por processo mpv (t_abf1f2be). */
function resolveLogDir(): string {
  // app.getPath('logs') é o diretório de logs do Electron; fallback userData.
  try {
    return path.join(app.getPath('logs'), 'mpv');
  } catch {
    return path.join(app.getPath('userData'), 'logs', 'mpv');
  }
}

let viewportHost: ElectronViewportHost | null = null;
let overlayHost: ElectronOverlayHost | null = null;

/**
 * Caminho do `index.html` do bundle buildado: empacotado usa o staging
 * (`<app>/renderer/`); em dev, o build do Vite fica em apps/frontend/dist.
 * Compartilhado pela janela principal e pela rota `?view=overlay` (N6).
 */
function resolveFrontendIndex(): string {
  return app.isPackaged
    ? path.join(app.getAppPath(), 'renderer', 'index.html')
    : path.resolve(moduleDir, '..', '..', 'frontend', 'dist', 'index.html');
}

/**
 * Carrega a rota leve do Overlay HUD: mesmo bundle React/Vite da janela
 * principal, com `?view=overlay` (query no dev server; option `query` no
 * loadFile empacotado). O mesmo `preload.cjs` sandboxed é injetado nas
 * webPreferences da janela (ver ElectronOverlayHost).
 */
async function loadOverlayPage(win: BrowserWindow): Promise<void> {
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl !== undefined && devServerUrl.length > 0) {
    const url = new URL(devServerUrl);
    url.searchParams.set('view', 'overlay');
    await win.loadURL(url.toString());
    return;
  }
  await win.loadFile(resolveFrontendIndex(), { query: { view: 'overlay' } }).catch(() => {
    // Frontend ainda não buildado: janela em branco, sem crash.
  });
}

function createServices(): IpcDependencies {
  // node:sqlite é o backend do catálogo (M3); sem ele, o Store cai no modo
  // NDJSON legado com a mesma API (fallback documentado no handoff).
  if (!isSqliteAvailable()) {
    console.warn(
      '[store] node:sqlite indisponível neste runtime — catálogo em modo NDJSON legado (fallback).',
    );
  }
  const store = new Store(resolveStoreDir());
  // ADR-004 §1: o Core não conhece rede nem Electron — Desktop injeta o
  // opener fetch e o diálogo nativo.
  const sync = new SyncService(store, createRemoteStreamOpener());
  const playlists = new PlaylistService(store, sync, electronPlaylistDialogs);
  const catalog = new CatalogService(store);
  const viewport = new ElectronViewportHost(() => mainWindow);
  viewportHost = viewport;
  // Overlay HUD (PLAYER-OVERLAY-BE): janela filha da viewport, criada de
  // forma lazy — só existe com mídia ativa (applyStatus no onChange abaixo).
  overlayHost = new ElectronOverlayHost({
    getParent: () => viewport.getWindow(),
    preloadPath: path.join(moduleDir, 'preload.cjs'),
    loadOverlay: loadOverlayPage,
  });
  // N4: no primeiro play o motor emite `loading` ANTES de viewport.ensure()
  // — a Overlay ainda não tem pai e não nasce. O wrapper re-dispara
  // notifyParentReady() assim que a viewport é criada, para o HUD existir
  // no primeiro frame em vez de esperar o próximo emit (até ~5 s de connect).
  const engineViewport: ViewportHost = {
    ensure: () => {
      const hwnd = viewport.ensure();
      overlayHost?.notifyParentReady();
      return hwnd;
    },
    setBounds: (bounds) => viewport.setBounds(bounds),
    getWindow: () => viewport.getWindow(),
    destroy: () => viewport.destroy(),
  };
  const player = new MpvPlayerEngine({
    store,
    resourcesDirs: resolveResourcesDirs(),
    // a viewport dedicada é janela filha da principal: bounds em DIPs relativos
    // à área de conteúdo são convertidos pelo Main (ADR-001).
    viewport: engineViewport,
    logDir: resolveLogDir(),
    // Marco 5 (C): cache de shaders GPU em <userData>/shader-cache — evita
    // recompilar shaders a cada spawn e mantém o dir fora do diretório de logs.
    shaderCacheDir: path.join(app.getPath('userData'), 'shader-cache'),
  });
  // Toda mutação do motor é emitida para as janelas abertas (canal PLAYER_STATE_CHANGED).
  player.onChange((state) => {
    const viewportWin = viewportHost?.getWindow() ?? null;
    for (const win of BrowserWindow.getAllWindows()) {
      // a janela da viewport não tem página: não recebe broadcast (nitpick 17)
      if (viewportWin !== null && win.id === viewportWin.id) continue;
      win.webContents.send(IPC_CHANNELS.PLAYER_STATE_CHANGED, state);
    }
    // Overlay HUD lazy: cria com mídia ativa, libera em idle/stop/dispose.
    // A janela Overlay tem página e já está em getAllWindows(), então recebe
    // o mesmo broadcast acima sem tratamento extra.
    overlayHost?.applyStatus(state.status);
  });
  // Update (M4): serviço construído com deps padrão (modo detectado por
  // PORTABLE_EXECUTABLE_FILE, versão via app.getVersion()); o emitter e os
  // canais iptv:update:* são registrados em ipc.ts quando o serviço é injetado.
  const update = new UpdateService();
  // Gateway/BFF (M6, opt-in): off por padrão; só sobe quando o toggle
  // "Compartilhar biblioteca na rede local" é ativado nas Configurações.
  // A configuração (enabled/port/token) persiste nas settings do Store.
  const gateway = new GatewayHost({
    store,
    playlists,
    catalog,
    version: app.getVersion(),
  });
  return {
    playlists,
    catalog,
    player,
    update,
    gateway,
    // Getter lazy: o broadcast de UPDATE_STATE_CHANGED lê a janela da
    // viewport no momento do envio (viewportHost é criado aqui em cima).
    viewport: { getWindow: () => viewport.getWindow() },
    // B1 (PLAYER-OVERLAY-BE): o handler de PLAYER_SET_VIEWPORT descarta
    // chamadas cujo sender seja a janela Overlay — o HUD nunca move o mpv.
    overlay: { getWindow: () => overlayHost?.getWindow() ?? null },
    // PLAYER-OVERLAY-FE: destino dos comandos da Overlay (teatro/tela cheia)
    // e do broadcast do estado de view. Getter lazy: mainWindow é criado
    // depois de createServices.
    getMainWindow: () => mainWindow,
  };
}

async function createWindow(services: IpcDependencies): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    title: 'M3UDeck',
    icon: resolveWindowIcon(),
    backgroundColor: '#101418',
    webPreferences: {
      preload: path.join(moduleDir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl !== undefined && devServerUrl.length > 0) {
    await win.loadURL(devServerUrl);
  } else {
    // Empacotado: o staging (scripts/release/stage-app.mjs) coloca o renderer
    // em <app>/renderer/; em dev, o build do Vite fica em apps/frontend/dist.
    await win.loadFile(resolveFrontendIndex()).catch(() => {
      // Frontend ainda não buildado: mantém a janela com página em branco.
    });
  }

  // Auto-refresh das fontes habilitadas ao abrir o app (ADR-002).
  void (async () => {
    for (const source of services.playlists.listSources()) {
      if (source.enabled && source.autoRefresh) {
        try {
          await services.playlists.syncSource(source.id);
        } catch {
          // erro já registrado em source.lastError pelo SyncService
        }
      }
    }
  })();

  return win;
}

let currentServices: IpcDependencies | null = null;
let mainWindow: BrowserWindow | null = null;

void app.whenReady().then(async () => {
  // Serviços e handlers IPC registrados uma única vez (fora de createWindow),
  // evitando canal duplicado quando `activate` recria a janela.
  const services = createServices();
  currentServices = services;
  registerIpcHandlers(services);
  // Restaura o gateway no boot quando a configuração estava ligada (opt-in).
  void services.gateway?.restore();

  await createWindow(services);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow(services);
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

// Encerramento limpo do processo mpv filho (ADR-001 Segurança): nunca deixa
// zumbis no Windows. `before-quit` é interceptado uma única vez: aguarda o
// `dispose()` (envia `quit` pelo IPC e mata o processo) e então sai de fato.
let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  const player = currentServices?.player;
  if (player === undefined) return;
  event.preventDefault();
  quitting = true;
  void Promise.all([
    player.dispose().catch(() => undefined),
    currentServices?.gateway?.dispose().catch(() => undefined),
  ])
    .finally(() => {
      // N7: overlayHost.destroy() removido — player.dispose() já emite idle,
      // que libera a janela Overlay via applyStatus (caminho canônico).
      app.quit();
    });
});