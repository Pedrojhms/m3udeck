import { createRequire } from 'node:module';
import type {
  UpdateCheckResult,
  UpdateMode,
  UpdateStateChangedEvent,
  UpdateStatus,
} from '@m3udeck/contracts';

/**
 * Serviço de atualização (Marco 4, ADR-003):
 * - checagem da release mais recente na GitHub API (repo Pedrojhms/m3udeck);
 * - modo `'nsis'`: download via electron-updater (`autoDownload = false`) com
 *   progresso publicado em `UPDATE_STATE_CHANGED` e `quitAndInstall()`;
 * - modo `'portable'`: `install()` é no-op e `openReleasePage()` abre a
 *   Release no navegador (allowlist GitHub).
 *
 * Toda a superfície de rede/updater/navegador é injetável para que os testes
 * rodem sem rede e sem Electron real.
 */

const GITHUB_LATEST_RELEASE_URL =
  'https://api.github.com/repos/Pedrojhms/m3udeck/releases/latest';
const GITHUB_ACCEPT_HEADER = 'application/vnd.github+json';
/** Prefixo da allowlist de URLs de release abertas no navegador. */
const RELEASE_URL_PREFIX = 'https://github.com/Pedrojhms/m3udeck/releases';

interface GitHubRelease {
  tag_name?: unknown;
  body?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

/**
 * Superfice mínima de `electron-updater.autoUpdater` usada pelo serviço.
 * Mantida estrutural para que os testes injectem um fake sem o pacote real.
 * `checkForUpdates()` é obrigatório antes de `downloadUpdate()` (sem ela o
 * electron-updater real rejeita com "Please check update first"); o evento de
 * progresso é `'download-progress'` (não `'progress'`).
 */
export interface UpdateDownloader {
  autoDownload: boolean;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<void>;
  /** `(isSilent, isForceRunAfter)`: instalador visível + app reabrindo após o update. */
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): void;
  on(event: 'update-downloaded', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
}

export interface UpdateServiceDeps {
  /** Override da detecção de modo (testes); padrão: env `PORTABLE_EXECUTABLE_FILE`. */
  mode?: UpdateMode;
  /** Fetch da GitHub API (testes injectam mock; padrão: `fetch` global). */
  fetchImpl?: typeof fetch;
  /** Updater NSIS (testes injectam fake; padrão: electron-updater lazy). */
  downloader?: UpdateDownloader;
  /** Abre URL no navegador padrão (testes injectam fake; padrão: shell.openExternal). */
  openExternal?: (url: string) => Promise<void> | void;
  /** Versão atual do app (testes injectam; padrão: `app.getVersion()` do Electron). */
  appVersion?: string;
  /** Callback de publicação de estado (wiring IPC define via setEmitter). */
  emit?: (event: UpdateStateChangedEvent) => void;
  /** Timestamp ISO corrente (testes injectam relógio determinístico). */
  now?: () => string;
}

const nodeRequire = createRequire(import.meta.url);

/**
 * Resolve `autoUpdater` do pacote electron-updater INSTALADO (bug 1).
 * Em ESM ("type": "module") `await import('electron-updater')` retorna o
 * namespace com `autoUpdater === undefined`: o módulo CJS expõe o objeto
 * apenas via getter em `mod.default.autoUpdater`. `nodeRequire` lê o CJS
 * direto e o fallback cobre as duas formas de exposição; a validação
 * explícita garante que uma falha de carregamento vire uma mensagem real
 * no UpdateBanner em vez de um TypeError opaco no install().
 */
export function loadAutoUpdater(): UpdateDownloader {
  const mod = nodeRequire('electron-updater') as {
    autoUpdater?: UpdateDownloader;
    default?: { autoUpdater?: UpdateDownloader };
  };
  const autoUpdater = mod.default?.autoUpdater ?? mod.autoUpdater;
  if (autoUpdater === undefined) {
    throw new Error('electron-updater carregado mas autoUpdater ausente');
  }
  return autoUpdater;
}

/** Versão corrente do app: Electron quando disponível, senão fallback dev. */
function detectAppVersion(): string {
  try {
    const { app } = nodeRequire('electron') as { app: { getVersion(): string } };
    return app.getVersion();
  } catch {
    return '0.0.0';
  }
}

/** `'portable'` quando o electron-builder define `PORTABLE_EXECUTABLE_FILE`. */
export function detectUpdateMode(): UpdateMode {
  const portable = process.env['PORTABLE_EXECUTABLE_FILE'];
  return typeof portable === 'string' && portable.length > 0 ? 'portable' : 'nsis';
}

/** Remove o prefixo `v`/`V` da tag; lança se a tag for vazia/ausente. */
function parseTagVersion(tag: unknown): string {
  if (typeof tag !== 'string') {
    throw new Error('release sem tag_name válido');
  }
  const version = tag.trim().replace(/^[vV]/, '');
  if (version.length === 0) {
    throw new Error('release com tag_name vazia');
  }
  return version;
}

/** Segmentos numéricos iniciais de uma versão (`0.2.0-beta` → `[0, 2, 0]`). */
function versionSegments(version: string): number[] {
  const match = /^(\d+(?:\.\d+)*)/.exec(version);
  if (match === null) return [];
  return match[1]!.split('.').map((part) => Number.parseInt(part, 10));
}

/** Compara versões pelos segmentos numéricos iniciais (pré-release ignorada). */
export function compareVersions(a: string, b: string): number {
  const left = versionSegments(a);
  const right = versionSegments(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

/**
 * Asset do formato atual: nome exato `M3UDeck-Setup-<versão>.exe` (NSIS) ou
 * `M3UDeck-Portable-<versão>.exe` (Portable); sem match exato, qualquer asset
 * com o prefixo do formato; sem nenhum, `null`.
 */
function pickAssetName(assets: unknown, mode: UpdateMode, version: string): string | null {
  if (!Array.isArray(assets)) return null;
  const names = assets
    .map((asset) => (typeof (asset as { name?: unknown })?.name === 'string'
      ? (asset as { name: string }).name
      : null))
    .filter((name): name is string => name !== null);
  const prefix = mode === 'nsis' ? 'M3UDeck-Setup-' : 'M3UDeck-Portable-';
  const exact = `${prefix}${version}.exe`;
  if (names.includes(exact)) return exact;
  return names.find((name) => name.startsWith(prefix) && name.endsWith('.exe')) ?? null;
}

/** Allowlist: apenas a página de releases do repositório em github.com. */
export function isAllowedReleaseUrl(url: string): boolean {
  return url.startsWith(RELEASE_URL_PREFIX);
}

export class UpdateService {
  private readonly mode: UpdateMode;
  private readonly currentVersion: string;
  private readonly deps: UpdateServiceDeps;
  private state: UpdateCheckResult;
  private downloader: UpdateDownloader | null = null;
  private installPromise: Promise<void> | null = null;

  constructor(deps: UpdateServiceDeps = {}) {
    this.deps = deps;
    this.mode = deps.mode ?? detectUpdateMode();
    this.currentVersion = deps.appVersion ?? detectAppVersion();
    this.state = {
      mode: this.mode,
      status: 'idle',
      currentVersion: this.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      releaseNotes: null,
      assetName: null,
      checkedAt: null,
      error: null,
    };
  }

  /** Publica o emissor de eventos (wiring IPC: broadcast para todas as janelas principais). */
  setEmitter(emit: (event: UpdateStateChangedEvent) => void): void {
    this.deps.emit = emit;
  }

  getState(): UpdateCheckResult {
    return { ...this.state };
  }

  private emit(event: UpdateStateChangedEvent): void {
    this.deps.emit?.(event);
  }

  private setStatus(status: UpdateStatus, progressPercent: number | null, withResult: boolean): void {
    this.state = { ...this.state, status };
    this.emit({
      status,
      progressPercent,
      result: withResult ? this.getState() : null,
    });
  }

  /** Checa a release mais recente na GitHub API e atualiza o estado. */
  async check(): Promise<UpdateCheckResult> {
    this.setStatus('checking', null, false);
    try {
      const fetchImpl = this.deps.fetchImpl ?? fetch;
      const response = await fetchImpl(GITHUB_LATEST_RELEASE_URL, {
        headers: { Accept: GITHUB_ACCEPT_HEADER },
      });
      const checkedAt = (this.deps.now ?? (() => new Date().toISOString()))();
      // 404 = repositório sem nenhuma Release publicada: é o estado normal
      // antes da primeira release — "sem atualizações disponíveis", sem banner
      // de erro no startup (t_62906c2a).
      if (response.status === 404) {
        this.state = {
          mode: this.mode,
          status: 'not-available',
          currentVersion: this.currentVersion,
          latestVersion: null,
          updateAvailable: false,
          releaseUrl: null,
          releaseNotes: null,
          assetName: null,
          checkedAt,
          error: null,
        };
        this.setStatus(this.state.status, null, true);
        return this.getState();
      }
      if (!response.ok) {
        throw new Error(`GitHub API respondeu ${String(response.status)}`);
      }
      const release = (await response.json()) as GitHubRelease;
      const latestVersion = parseTagVersion(release.tag_name);
      const updateAvailable = compareVersions(latestVersion, this.currentVersion) > 0;
      const notes = typeof release.body === 'string' && release.body.length > 0
        ? release.body
        : null;
      this.state = {
        mode: this.mode,
        status: updateAvailable ? 'available' : 'not-available',
        currentVersion: this.currentVersion,
        latestVersion,
        updateAvailable,
        releaseUrl: typeof release.html_url === 'string' ? release.html_url : null,
        releaseNotes: notes,
        assetName: pickAssetName(release.assets, this.mode, latestVersion),
        checkedAt,
        error: null,
      };
    } catch (error) {
      this.state = {
        ...this.state,
        status: 'error',
        checkedAt: (this.deps.now ?? (() => new Date().toISOString()))(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    this.setStatus(this.state.status, null, true);
    return this.getState();
  }

  /**
   * NSIS: baixa a atualização (com progresso) e instala ao reiniciar.
   * Portable: no-op — a atualização é manual via `openReleasePage`.
   */
  async install(): Promise<void> {
    if (this.mode === 'portable') return;
    if (this.installPromise !== null) return this.installPromise;
    this.installPromise = this.runInstall().finally(() => {
      this.installPromise = null;
    });
    return this.installPromise;
  }

  private async runInstall(): Promise<void> {
    if (this.state.status === 'downloaded') {
      // bug 1: resolução do downloader DENTRO do try/catch — qualquer falha
      // (pacote ausente, autoUpdater indefinido) vira failInstall com a
      // mensagem real para o UpdateBanner, não um TypeError opaco.
      try {
        const downloader = await this.resolveDownloader();
        downloader.quitAndInstall(false, true);
      } catch (error) {
        this.failInstall(error);
        throw error;
      }
      return;
    }
    // Retry: após um erro o install pode reiniciar enquanto a atualização
    // ainda está disponível (o banner oferece "Tentar novamente").
    const canInstall =
      this.state.status === 'available' ||
      (this.state.status === 'error' && this.state.updateAvailable);
    if (!canInstall) {
      throw new Error('nenhuma atualização disponível para instalar');
    }
    this.state = { ...this.state, status: 'downloading', error: null };
    this.emit({ status: 'downloading', progressPercent: 0, result: null });
    try {
      // bug 1: resolveDownloader também dentro do try/catch — falha de
      // carregamento do electron-updater emite failInstall(error).
      const downloader = await this.resolveDownloader();
      // electron-updater real rejeita downloadUpdate() sem checkForUpdates()
      // prévio ("Please check update first") — a checagem inicial do serviço
      // usa fetch na GitHub API e não toca o updater.
      await downloader.checkForUpdates();
      await downloader.downloadUpdate();
      // O listener 'update-downloaded' já marca o estado; markDownloaded é
      // idempotente e cobre updaters que resolvem sem emitir o evento.
      this.markDownloaded();
      // (false, true): instalador visível ao usuário e app reabrindo depois;
      // o quit dispara `before-quit` no main, que dá dispose() no mpv filho.
      downloader.quitAndInstall(false, true);
    } catch (error) {
      this.failInstall(error);
      throw error;
    }
  }

  /** Marca o download concluído; idempotente (evento + resolução de promise). */
  private markDownloaded(): void {
    if (this.state.status === 'downloaded') return;
    this.state = { ...this.state, status: 'downloaded', error: null };
    this.emit({ status: 'downloaded', progressPercent: null, result: this.getState() });
  }

  private failInstall(error: unknown): void {
    if (this.state.status === 'error') return;
    this.state = {
      ...this.state,
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    };
    this.emit({ status: 'error', progressPercent: null, result: this.getState() });
  }

  private async resolveDownloader(): Promise<UpdateDownloader> {
    if (this.downloader !== null) return this.downloader;
    if (this.deps.downloader !== undefined) {
      this.downloader = this.deps.downloader;
    } else {
      // bug 1: em ESM o import dinâmico devolve namespace sem autoUpdater;
      // nodeRequire lê o CJS instalado diretamente.
      this.downloader = loadAutoUpdater();
    }
    this.downloader.autoDownload = false;
    // Listeners registrados uma única vez na criação: registrar a cada
    // install() duplicava eventos de progresso e vazava listener no retry.
    this.downloader.on('download-progress', (progress) => {
      const percent = Number.isFinite(progress.percent)
        ? Math.min(100, Math.max(0, Math.round(progress.percent)))
        : 0;
      this.emit({ status: 'downloading', progressPercent: percent, result: null });
    });
    this.downloader.on('update-downloaded', () => {
      this.markDownloaded();
    });
    this.downloader.on('error', (error) => {
      this.failInstall(error);
    });
    return this.downloader;
  }

  /** Abre a Release mais recente no navegador (allowlist GitHub). */
  async openReleasePage(): Promise<void> {
    const url = this.state.releaseUrl;
    if (url === null) {
      throw new Error('nenhuma release conhecida — execute check() primeiro');
    }
    if (!isAllowedReleaseUrl(url)) {
      throw new Error(`URL fora da allowlist GitHub: ${url}`);
    }
    const open = this.deps.openExternal ?? (await import('electron')).shell.openExternal;
    await open(url);
  }
}