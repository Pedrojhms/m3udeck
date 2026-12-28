import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC_CHANNELS } from '@iptv/contracts';
import { CatalogService } from './catalog.js';
import type { IpcDependencies } from './ipc.js';
import { registerIpcHandlers } from './ipc.js';
import { PlaylistService } from './playlists.js';
import { PlayerStub } from './player-stub.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function resolveStoreDir(): string {
  return path.join(app.getPath('userData'), 'iptv-data');
}

function createServices(): IpcDependencies {
  const store = new Store(resolveStoreDir());
  const sync = new SyncService(store);
  const playlists = new PlaylistService(store, sync);
  const catalog = new CatalogService(store);
  const player = new PlayerStub();
  // Toda mutação do stub é emitida para as janelas abertas (canal PLAYER_STATE_CHANGED).
  player.onChange((state) => {
    for (const win of BrowserWindow.getAllWindows()) {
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

void app.whenReady().then(async () => {
  // Serviços e handlers IPC registrados uma única vez (fora de createWindow),
  // evitando canal duplicado quando `activate` recria a janela.
  const services = createServices();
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