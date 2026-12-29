import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS } from '@m3udeck/contracts';
import { CatalogService } from './catalog.js';
import type { IpcDependencies } from './ipc.js';
import { registerIpcHandlers } from './ipc.js';
import { MpvPlayerEngine } from './player-engine.js';
import { PlaylistService } from './playlists.js';
import { Store, isSqliteAvailable } from './store.js';
import { SyncService } from './sync.js';
import { ElectronViewportHost } from './viewport-host.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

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

function createServices(): IpcDependencies {
  // node:sqlite é o backend do catálogo (M3); sem ele, o Store cai no modo
  // NDJSON legado com a mesma API (fallback documentado no handoff).
  if (!isSqliteAvailable()) {
    console.warn(
      '[store] node:sqlite indisponível neste runtime — catálogo em modo NDJSON legado (fallback).',
    );
  }
  const store = new Store(resolveStoreDir());
  const sync = new SyncService(store);
  const playlists = new PlaylistService(store, sync);
  const catalog = new CatalogService(store);
  viewportHost = new ElectronViewportHost(() => mainWindow);
  const player = new MpvPlayerEngine({
    store,
    resourcesDirs: resolveResourcesDirs(),
    // a viewport dedicada é janela filha da principal: bounds em DIPs relativos
    // à área de conteúdo são convertidos pelo Main (ADR-001).
    viewport: viewportHost,
    logDir: resolveLogDir(),
  });
  // Toda mutação do motor é emitida para as janelas abertas (canal PLAYER_STATE_CHANGED).
  player.onChange((state) => {
    const viewportWin = viewportHost?.getWindow() ?? null;
    for (const win of BrowserWindow.getAllWindows()) {
      // a janela da viewport não tem página: não recebe broadcast (nitpick 17)
      if (viewportWin !== null && win.id === viewportWin.id) continue;
      win.webContents.send(IPC_CHANNELS.PLAYER_STATE_CHANGED, state);
    }
  });
  return { playlists, catalog, player };
}

async function createWindow(services: IpcDependencies): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    title: 'IPTV Windows Player',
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
    const frontendIndex = path.resolve(moduleDir, '..', '..', 'frontend', 'dist', 'index.html');
    await win.loadFile(frontendIndex).catch(() => {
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
  void player
    .dispose()
    .catch(() => undefined)
    .finally(() => app.quit());
});