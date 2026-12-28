import { app, BrowserWindow } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CatalogService } from './catalog.js';
import { registerIpcHandlers } from './ipc.js';
import { PlaylistService } from './playlists.js';
import { PlayerStub } from './player-stub.js';
import { Store } from './store.js';
import { SyncService } from './sync.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

function resolveStoreDir(): string {
  return path.join(app.getPath('userData'), 'iptv-data');
}

async function createWindow(storeDir: string): Promise<BrowserWindow> {
  const store = new Store(storeDir);
  const sync = new SyncService(store);
  const playlists = new PlaylistService(store, sync);
  const catalog = new CatalogService(store);
  const player = new PlayerStub();

  registerIpcHandlers({ playlists, catalog, player });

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
    for (const source of playlists.listSources()) {
      if (source.enabled && source.autoRefresh) {
        try {
          await playlists.syncSource(source.id);
        } catch {
          // erro já registrado em source.lastError pelo SyncService
        }
      }
    }
  })();

  return win;
}

void app.whenReady().then(async () => {
  await createWindow(resolveStoreDir());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createWindow(resolveStoreDir());
    }
  });
});

app.on('window-all-closed', () => {
  app.quit();
});