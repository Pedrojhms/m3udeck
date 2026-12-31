import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type { BrowserWindow } from 'electron';
import type { UpdateCheckResult, UpdateStateChangedEvent } from '@m3udeck/contracts';
import type { CatalogService, PlaylistService } from '@m3udeck/core';
import { registerIpcHandlers } from './ipc.js';
import {
  compareVersions,
  detectUpdateMode,
  isAllowedReleaseUrl,
  loadAutoUpdater,
  UpdateService,
  type UpdateDownloader,
} from './update.js';

/**
 * Testes do UpdateService (Marco 4): parsing da release, detecção de modo,
 * máquina de estados e allowlist do open-release. Fetch, updater e navegador
 * são injectados — nenhum teste toca a rede nem o Electron real.
 */

// electron mockado para o wiring de ipc.ts (handlers + janelas do broadcast).
const mock = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sent: Array<{ windowId: number; channel: string; payload: unknown }> = [];
  const makeWin = (id: number) => ({
    id,
    webContents: {
      send: (channel: string, payload: unknown): void => {
        sent.push({ windowId: id, channel, payload });
      },
    },
  });
  const mainWin = makeWin(1);
  const viewportWin = makeWin(2);
  return {
    handlers,
    sent,
    mainWin,
    viewportWin,
    focused: mainWin,
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown): void => {
      mock.handlers.set(channel, handler);
    },
  },
  BrowserWindow: {
    getFocusedWindow: () => mock.focused,
    getAllWindows: () => [mock.mainWin, mock.viewportWin],
  },
}));

const FIXED_NOW = '2026-12-29T12:00:00.000Z';
const now = (): string => FIXED_NOW;

function makeFetch(body: unknown, options: { ok?: boolean; status?: number; error?: Error } = {}) {
  const calls: Array<{ url: string; accept: unknown }> = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, accept: (init?.headers as Record<string, unknown> | undefined)?.['Accept'] });
    if (options.error !== undefined) throw options.error;
    return {
      ok: options.ok ?? true,
      status: options.status ?? 200,
      json: async () => body,
    } as Response;
  }) as typeof fetch;
  return { impl, calls };
}

function releaseFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag_name: 'v0.2.0',
    body: 'Notas da release 0.2.0',
    html_url: 'https://github.com/Pedrojhms/m3udeck/releases/tag/v0.2.0',
    assets: [
      { name: 'M3UDeck-Setup-0.2.0.exe' },
      { name: 'M3UDeck-Portable-0.2.0.exe' },
      { name: 'M3UDeck-Setup-0.2.0.exe.blockmap' },
    ],
    ...overrides,
  };
}

function makeDownloader() {
  const listeners = new Map<string, Array<(payload: never) => void>>();
  const calls: string[] = [];
  const fire = (event: string, payload: unknown): void => {
    for (const listener of listeners.get(event) ?? []) {
      listener(payload as never);
    }
  };
  const downloader: UpdateDownloader = {
    autoDownload: true,
    checkForUpdates: async (): Promise<unknown> => {
      calls.push('checkForUpdates');
      return undefined;
    },
    downloadUpdate: async (): Promise<void> => {
      calls.push('downloadUpdate');
      fire('download-progress', { percent: 25 });
      fire('download-progress', { percent: 100 });
      fire('update-downloaded', undefined);
    },
    quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean): void => {
      // arguments recorded: the contract is quitAndInstall(false, true)
      calls.push(`quitAndInstall:${String(isSilent)},${String(isForceRunAfter)}`);
    },
    on: (event: string, listener: (payload: never) => void): void => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
  };
  return { downloader, calls, listeners };
}

function makeService(overrides: Partial<ConstructorParameters<typeof UpdateService>[0]> = {}) {
  const events: UpdateStateChangedEvent[] = [];
  const service = new UpdateService({
    appVersion: '0.1.0',
    now,
    emit: (event) => events.push(event),
    ...overrides,
  });
  return { service, events };
}

describe('detectUpdateMode', () => {
  const original = process.env['PORTABLE_EXECUTABLE_FILE'];

  afterEach(() => {
    if (original === undefined) delete process.env['PORTABLE_EXECUTABLE_FILE'];
    else process.env['PORTABLE_EXECUTABLE_FILE'] = original;
  });

  it("'portable' quando PORTABLE_EXECUTABLE_FILE está definido; senão 'nsis'", () => {
    delete process.env['PORTABLE_EXECUTABLE_FILE'];
    expect(detectUpdateMode()).toBe('nsis');
    process.env['PORTABLE_EXECUTABLE_FILE'] = 'C:\\Apps\\M3UDeck\\M3UDeck.exe';
    expect(detectUpdateMode()).toBe('portable');
  });
});

describe('compareVersions / isAllowedReleaseUrl', () => {
  it('compara versões numéricas e ignora pré-release', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBe(1);
    expect(compareVersions('0.1.0', '0.2.0')).toBe(-1);
    expect(compareVersions('1.0', '1.0.0')).toBe(0);
    expect(compareVersions('2.0.0-beta', '2.0.0')).toBe(0);
  });

  it('allowlist aceita apenas a página de releases do repo em github.com', () => {
    expect(isAllowedReleaseUrl('https://github.com/Pedrojhms/m3udeck/releases/tag/v0.2.0')).toBe(true);
    expect(isAllowedReleaseUrl('https://github.com/Pedrojhms/m3udeck/releases')).toBe(true);
    expect(isAllowedReleaseUrl('https://evil.com/github.com/Pedrojhms/m3udeck/releases')).toBe(false);
    expect(isAllowedReleaseUrl('http://github.com/Pedrojhms/m3udeck/releases')).toBe(false);
  });
});

describe('loadAutoUpdater — regressão ESM/NSIS (bug 1)', () => {
  it('carrega o autoUpdater REAL do pacote electron-updater instalado em ESM', () => {
    // Em ESM ("type": "module") o import dinâmico do CJS devolve namespace
    // sem autoUpdater; o serviço resolve via nodeRequire. Este teste prova o
    // carregamento real do pacote instalado — sem mock do próprio pacote.
    // O electron-updater constrói o NsisUpdater lendo require('electron').app
    // no load; fora do runtime Electron o pacote 'electron' resolve para uma
    // string (caminho do binário), então injetamos um stub de app no cache do
    // require antes de carregar e o removemos depois.
    const req = createRequire(import.meta.url);
    const electronPath = req.resolve('electron');
    const stub = {
      id: electronPath,
      filename: electronPath,
      loaded: true,
      exports: {
        app: {
          getVersion: () => '0.3.0',
          getName: () => 'm3u-deck',
          isPackaged: false,
          getAppPath: () => 'C:\\App',
          getPath: () => 'C:\\Data',
          whenReady: () => Promise.resolve(),
          on: () => undefined,
          once: () => undefined,
          quit: () => undefined,
          relaunch: () => undefined,
        },
      },
    };
    req.cache[electronPath] = stub as never;
    try {
      const autoUpdater = loadAutoUpdater();
      expect(autoUpdater).toBeDefined();
      expect(typeof autoUpdater.checkForUpdates).toBe('function');
      expect(typeof autoUpdater.downloadUpdate).toBe('function');
      expect(typeof autoUpdater.quitAndInstall).toBe('function');
      expect(typeof autoUpdater.on).toBe('function');
    } finally {
      delete req.cache[electronPath];
    }
  });
});

describe('UpdateService.check — parsing da release', () => {
  it('NSIS: remove o prefixo v, extrai notas e prefer o asset Setup do formato', async () => {
    const { impl, calls } = makeFetch(releaseFixture());
    const { service, events } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();

    expect(calls).toEqual([
      {
        url: 'https://api.github.com/repos/Pedrojhms/m3udeck/releases/latest',
        accept: 'application/vnd.github+json',
      },
    ]);
    expect(result).toEqual({
      mode: 'nsis',
      status: 'available',
      currentVersion: '0.1.0',
      latestVersion: '0.2.0',
      updateAvailable: true,
      releaseUrl: 'https://github.com/Pedrojhms/m3udeck/releases/tag/v0.2.0',
      releaseNotes: 'Notas da release 0.2.0',
      assetName: 'M3UDeck-Setup-0.2.0.exe',
      checkedAt: FIXED_NOW,
      error: null,
    });
    // máquina de eventos: checking (sem snapshot) → available (snapshot cheio)
    expect(events).toEqual([
      { status: 'checking', progressPercent: null, result: null },
      { status: 'available', progressPercent: null, result },
    ]);
    expect(service.getState()).toEqual(result);
  });

  it('Portable: prefere o asset Portable do formato', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { service } = makeService({ mode: 'portable', fetchImpl: impl });
    const result = await service.check();
    expect(result.mode).toBe('portable');
    expect(result.assetName).toBe('M3UDeck-Portable-0.2.0.exe');
  });

  it('versão igual à atual → not-available; release sem asset do formato → assetName null', async () => {
    const { impl } = makeFetch(
      releaseFixture({ tag_name: 'v0.1.0', assets: [{ name: 'other.exe' }] }),
    );
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.status).toBe('not-available');
    expect(result.updateAvailable).toBe(false);
    expect(result.latestVersion).toBe('0.1.0');
    expect(result.assetName).toBeNull();
  });

  it('fallback de asset por prefixo quando não há match exato', async () => {
    const { impl } = makeFetch(releaseFixture({ assets: [{ name: 'M3UDeck-Setup-0.3.0.exe' }] }));
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.assetName).toBe('M3UDeck-Setup-0.3.0.exe');
  });

  it('erro de rede → status error com mensagem e checkedAt preenchido', async () => {
    const { impl } = makeFetch(null, { error: new Error('rede caiu') });
    const { service, events } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.status).toBe('error');
    expect(result.error).toBe('rede caiu');
    expect(result.checkedAt).toBe(FIXED_NOW);
    expect(events[events.length - 1]).toEqual({
      status: 'error',
      progressPercent: null,
      result,
    });
  });

  it('HTTP não-ok → status error com o código da API', async () => {
    const { impl } = makeFetch(null, { ok: false, status: 403 });
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.status).toBe('error');
    expect(result.error).toContain('403');
  });

  it('404 da API (repo sem release publicada) → not-available sem banner de erro', async () => {
    const { impl } = makeFetch(null, { ok: false, status: 404 });
    const { service, events } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.status).toBe('not-available');
    expect(result.latestVersion).toBeNull();
    expect(result.updateAvailable).toBe(false);
    expect(result.releaseUrl).toBeNull();
    expect(result.releaseNotes).toBeNull();
    expect(result.assetName).toBeNull();
    expect(result.error).toBeNull();
    expect(result.checkedAt).toBe(FIXED_NOW);
    expect(events[events.length - 1]).toEqual({
      status: 'not-available',
      progressPercent: null,
      result,
    });
  });

  it('tag ausente/vazia → status error', async () => {
    const { impl } = makeFetch(releaseFixture({ tag_name: '  v  ' }));
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl });
    const result = await service.check();
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/tag_name/);
  });
});

describe('UpdateService.install — máquina de estados NSIS', () => {
  it('available → downloading (com progresso) → downloaded → quitAndInstall', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { downloader, calls } = makeDownloader();
    const { service, events } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    await service.check();
    await service.install();

    expect(downloader.autoDownload).toBe(false);
    // checkForUpdates() precede downloadUpdate() — sem ele o electron-updater
    // real rejeita com "Please check update first".
    expect(calls).toEqual(['checkForUpdates', 'downloadUpdate', 'quitAndInstall:false,true']);
    const downloading = events.filter((event) => event.status === 'downloading');
    expect(downloading.map((event) => event.progressPercent)).toEqual([0, 25, 100]);
    expect(downloading.every((event) => event.result === null)).toBe(true);
    const last = events[events.length - 1]!;
    expect(last.status).toBe('downloaded');
    expect(last.result?.status).toBe('downloaded');
    expect(service.getState().status).toBe('downloaded');
  });

  it('install repetido após downloaded chama quitAndInstall sem baixar de novo', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { downloader, calls } = makeDownloader();
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    await service.check();
    await service.install();
    await service.install();
    expect(calls).toEqual([
      'checkForUpdates',
      'downloadUpdate',
      'quitAndInstall:false,true',
      'quitAndInstall:false,true',
    ]);
  });

  it('erro de download → status error e install rejeita', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { downloader } = makeDownloader();
    downloader.downloadUpdate = async (): Promise<void> => {
      throw new Error('checksum inválido');
    };
    const { service, events } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    await service.check();
    await expect(service.install()).rejects.toThrow('checksum inválido');
    expect(events[events.length - 1]!.status).toBe('error');
    expect(service.getState().error).toBe('checksum inválido');
  });

  it('retry após erro: segunda tentativa refaz checkForUpdates → downloadUpdate', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { downloader, calls, listeners } = makeDownloader();
    let attempts = 0;
    const realDownload = downloader.downloadUpdate;
    downloader.downloadUpdate = async (): Promise<void> => {
      attempts += 1;
      if (attempts === 1) {
        calls.push('downloadUpdate');
        throw new Error('rede caiu no meio');
      }
      await realDownload.call(downloader);
    };
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    await service.check();
    await expect(service.install()).rejects.toThrow('rede caiu no meio');
    expect(service.getState().status).toBe('error');
    // a atualização continua disponível: o banner oferece "Tentar novamente"
    expect(service.getState().updateAvailable).toBe(true);
    await service.install();
    expect(calls).toEqual([
      'checkForUpdates',
      'downloadUpdate',
      'checkForUpdates',
      'downloadUpdate',
      'quitAndInstall:false,true',
    ]);
    expect(service.getState().status).toBe('downloaded');
    // listeners registrados uma única vez na criação do downloader — o retry
    // não duplica eventos de progresso nem vaza listener.
    expect(listeners.get('download-progress')?.length).toBe(1);
    expect(listeners.get('update-downloaded')?.length).toBe(1);
    expect(listeners.get('error')?.length).toBe(1);
  });

  it('erro de check() (updateAvailable false) → install rejeita sem tocar o updater', async () => {
    const { impl } = makeFetch(null, { error: new Error('rede caiu') });
    const { downloader, calls } = makeDownloader();
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    await service.check();
    expect(service.getState().updateAvailable).toBe(false);
    await expect(service.install()).rejects.toThrow(/nenhuma atualização/);
    expect(calls).toEqual([]);
  });

  it('install sem atualização disponível rejeita', async () => {
    const { service } = makeService({ mode: 'nsis' });
    await expect(service.install()).rejects.toThrow(/nenhuma atualização/);
  });

  it('Portable: install é no-op (não toca o updater)', async () => {
    const { downloader, calls } = makeDownloader();
    const { service } = makeService({ mode: 'portable', downloader });
    await service.install();
    expect(calls).toEqual([]);
    expect(service.getState().status).toBe('idle');
  });
});

describe('UpdateService.openReleasePage — allowlist GitHub', () => {
  it('abre a URL da release no navegador quando dentro da allowlist', async () => {
    const { impl } = makeFetch(releaseFixture());
    const opened: string[] = [];
    const { service } = makeService({
      mode: 'portable',
      fetchImpl: impl,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    await service.check();
    await service.openReleasePage();
    expect(opened).toEqual(['https://github.com/Pedrojhms/m3udeck/releases/tag/v0.2.0']);
  });

  it('URL fora da allowlist é rejeitada e não abre nada', async () => {
    const { impl } = makeFetch(releaseFixture({ html_url: 'https://evil.com/phish' }));
    const opened: string[] = [];
    const { service } = makeService({
      mode: 'portable',
      fetchImpl: impl,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    await service.check();
    await expect(service.openReleasePage()).rejects.toThrow(/allowlist/);
    expect(opened).toEqual([]);
  });

  it('sem checagem prévia (releaseUrl null) rejeita pedindo o check', async () => {
    const { service } = makeService({ mode: 'portable' });
    await expect(service.openReleasePage()).rejects.toThrow(/check\(\)/);
  });
});

describe('wiring IPC — canais iptv:update:*', () => {
  it('registra os 4 canais, publica estado em broadcast (pula a viewport) e instala via updater', async () => {
    const { impl } = makeFetch(releaseFixture());
    const { downloader, calls } = makeDownloader();
    const { service } = makeService({ mode: 'nsis', fetchImpl: impl, downloader });
    registerIpcHandlers({
      playlists: null as unknown as PlaylistService,
      catalog: null as unknown as CatalogService,
      player: null as unknown as never,
      update: service,
      viewport: { getWindow: () => mock.viewportWin as unknown as BrowserWindow },
    });

    const check = mock.handlers.get('iptv:update:check');
    const getState = mock.handlers.get('iptv:update:get-state');
    const install = mock.handlers.get('iptv:update:install');
    const openRelease = mock.handlers.get('iptv:update:open-release');
    expect(check).toBeDefined();
    expect(getState).toBeDefined();
    expect(install).toBeDefined();
    expect(openRelease).toBeDefined();

    const result = (await check!({})) as UpdateCheckResult;
    expect(result.status).toBe('available');
    expect(((await getState!({})) as UpdateCheckResult)).toEqual(result);

    // eventos publicados em broadcast no canal do contrato — todas as janelas
    // principais, pulando a janela da viewport (id 2, sem página).
    mock.sent.length = 0;
    await install!({});
    expect(calls).toEqual(['checkForUpdates', 'downloadUpdate', 'quitAndInstall:false,true']);
    expect(mock.sent.every((entry) => entry.windowId === mock.mainWin.id)).toBe(true);
    const statuses = mock.sent.map((entry) => {
      expect(entry.channel).toBe('iptv:update:state-changed');
      return (entry.payload as UpdateStateChangedEvent).status;
    });
    expect(statuses).toEqual(['downloading', 'downloading', 'downloading', 'downloaded']);

    // openReleasePage usa o openExternal injectado; recria service dedicado
    // para o canal (o registro anterior é sobrescrito pelo segundo register):
    const opened: string[] = [];
    const { service: service2 } = makeService({
      mode: 'portable',
      fetchImpl: makeFetch(releaseFixture()).impl,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    registerIpcHandlers({
      playlists: null as unknown as PlaylistService,
      catalog: null as unknown as CatalogService,
      player: null as unknown as never,
      update: service2,
      viewport: { getWindow: () => mock.viewportWin as unknown as BrowserWindow },
    });
    await mock.handlers.get('iptv:update:check')!({});
    await mock.handlers.get('iptv:update:open-release')!({});
    expect(opened).toEqual(['https://github.com/Pedrojhms/m3udeck/releases/tag/v0.2.0']);
  });

  it('sem update injetado os canais ficam não registrados', () => {
    mock.handlers.clear(); // mapa compartilhado: começa limpo
    registerIpcHandlers({
      playlists: null as unknown as PlaylistService,
      catalog: null as unknown as CatalogService,
      player: null as unknown as never,
    });
    expect(mock.handlers.has('iptv:update:check')).toBe(false);
    expect(mock.handlers.has('iptv:update:install')).toBe(false);
  });
});