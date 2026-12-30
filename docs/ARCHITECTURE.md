# Arquitetura — M3UDeck

Documento consolidado da arquitetura final do **M3UDeck** (nome público; repositório
`https://github.com/Pedrojhms/m3udeck`). Decisões de stack e modelo de dados estão
formalizadas nos ADRs em [`docs/adr/`](./adr):

- [ADR-001](./adr/001-stack-electron-mpv.md) — Stack Windows Electron + motor nativo `mpv`.
- [ADR-002](./adr/002-m3u-playlist-model.md) — Modelo de playlists Extended M3U/M3U8, categorização e cache.
- [ADR-003](./adr/003-empacotamento-windows-e-atualizacoes.md) — Empacotamento Windows, distribuição via GitHub Releases e atualizações.
- [ADR-004](./adr/004-core-gateway-bff.md) — Core desacoplado (`packages/core`) + Gateway/BFF local opcional (`packages/gateway`), contrato em [`docs/openapi/v1.yaml`](./openapi/v1.yaml).

## 1. Visão geral

Aplicativo desktop **Windows** (Electron + TypeScript + React) para importar, organizar
e reproduzir playlists **Extended M3U / M3U8** fornecidas pelo usuário (Canais ao vivo,
Filmes e Séries), com reprodução nativa via `mpv.exe`. O monorepo usa npm workspaces:

| Workspace | Pacote | Papel |
| :--- | :--- | :--- |
| `packages/contracts/` | `@m3udeck/contracts` | Fonte única dos tipos e canais IPC Main↔Renderer |
| `apps/backend/` | `@m3udeck/backend` | Processo Electron **Main** + **Preload** + serviços de domínio |
| `apps/frontend/` | `@m3udeck/frontend` | Renderer **React + Vite** (UI isolada) |

Scopes internos são `@m3udeck/*`; o prefixo dos canais IPC é `iptv:` e a global key do
preload é `iptvApi` (decisão do checkpoint humano M4 — ADR-003 §1).

## 2. Processos Electron

- **Main** (`apps/backend/src/main.ts`): fixa o nome do app (`app.setName('M3UDeck')`) e
  o diretório de dados em `%APPDATA%\M3UDeck` via `app.setPath('userData', ...)` —
  **compartilhado entre NSIS e Portable**. Constrói os serviços (`Store`, `SyncService`,
  `PlaylistService`, `CatalogService`, `MpvPlayerEngine`, `UpdateService`), registra os
  handlers IPC uma única vez (fora de `createWindow`, evitando canal duplicado no
  `activate`) e cria a janela principal (`contextIsolation: true`, `nodeIntegration: false`,
  `sandbox: true`). Em dev carrega `VITE_DEV_SERVER_URL`; empacotado, carrega
  `app.getAppPath()/renderer/index.html` (layout montado por `scripts/release/stage-app.mjs`).
- **Preload** (`apps/backend/src/preload.cts`): expõe a API tipada `window.iptvApi`
  (`IptvBridgeApi` de `@m3udeck/contracts`) — nenhum acesso direto a Node no Renderer.
- **Renderer** (`apps/frontend/`): React + Vite. Navegação por seções (Canais ao vivo,
  Filmes, Séries, Favoritos, Recentes, Gerenciar Playlists), catálogo virtualizado
  (`@tanstack/react-virtual`), casca do player e banner de atualização in-app
  (`UpdateBanner` + hook `useUpdate`).

## 3. Contratos IPC (`packages/contracts/`)

Toda comunicação Main↔Renderer passa pelos canais tipados em `IPC_CHANNELS`
(prefixo `iptv:`):

- **Playlists & Catálogo:** `iptv:playlist:list-sources|add-source|update-source|remove-source|sync-source|pick-local-file`, `iptv:catalog:query|groups|toggle-favorite`.
- **Player:** `iptv:player:diagnostics|set-binary-path|pick-binary|play|pause|resume|stop|seek|set-volume|set-muted|select-track|set-viewport|get-state`.
- **Update (ADR-003 §5):** `iptv:update:check|get-state|install|open-release`.
- **Eventos Main→Renderer:** `iptv:player:state-changed`, `iptv:playlist:sync-progress`,
  `iptv:update:state-changed`.

`IpcDependencies` (injetado em `registerIpcHandlers`) carrega `playlists`, `catalog`,
`player` e o campo opcional `update: UpdateService` — sem ele os canais `iptv:update:*`
não são registrados. Tipos compartilhados: `PlaylistSource`, `CatalogQuery`/`CatalogPage`
(paginação), `PlayerState`/`EngineDiagnostics`, `UpdateCheckResult`/`UpdateStateChangedEvent`
(estados `idle|checking|available|not-available|downloading|downloaded|error`).

## 4. Motor de reprodução (`mpv`)

- `mpv.exe` **bundled** (v0.42.0-5-g55d3feb45, x86_64-v3 — ADR-003 §3) como processo
  filho, controlado por **JSON IPC em Named Pipe** (`\\.\pipe\iptv-player-mpv-<pid>-<seq>`)
  e embutido na janela via **`--wid=<HWND>`** numa viewport dedicada (child
  `BrowserWindow`, bounds sincronizados por IPC — `ElectronViewportHost`).
- Comandos na forma **array** (`['loadfile', url, 'replace']`, `['observe_property', id, prop]`,
  `['seek', start, 'absolute']` após o loadfile para `start > 0`) — o bundle mpv v0.42
  rejeita a forma objeto `{name:...}` e opções no `loadfile`.
- `hwdec=auto-safe`, `osc=no` (controles no React). Suporte nativo a H.265/HEVC, HLS,
  MPEG-TS, AAC/AC3/EAC3 e múltiplas faixas.
- Descoberta do binário (ADR-001 §3): caminho configurado pelo usuário → bundled
  (`resources/bin/mpv/mpv.exe` via `extraResources`) → `PATH`. Ausente → estado
  estruturado `missing_binary`, sem crash silencioso.
- Encerramento limpo: `before-quit` interceptado uma vez, `player.dispose()` envia `quit`
  pelo pipe e mata o processo antes de sair (sem zumbis no Windows).

## 5. Playlists, parser e persistência (300k+ itens)

- **Parser streaming** do Extended M3U (`packages/core/src/parser/`): tolerante a
  `#EXTINF`, `#EXTGRP`, `#EXTVLCOPT` (user-agent/referrer), BOM/CRLF e linhas malformadas
  (contabilizadas em `warningsCount`, nunca quebram a lista). Leitura incremental — o
  arquivo de 76 MB / ~290k entradas de `channels/` não é carregado inteiro em memória.
- **Classificação** `live | movie | series` por tipo da fonte + heurística de
  `group-title`/nome (padrões `S01E01`, palavras-chave VOD, extensões), extraindo
  `seriesName`/`season`/`episode` quando existentes (ADR-002 §3).
- **Store** (`packages/core/src/store.ts`, consumido pelo backend Desktop): catálogo, favoritos, histórico e preferências
  em **SQLite via `node:sqlite`** (backend primário, M3), com **fallback NDJSON legado**
  quando o runtime não expõe `node:sqlite` — mesma API nos dois modos. Indexação e
  consultas paginadas/streaming para listas 300k+ sem OOM no Main; deduplicação por ID
  determinístico (`sourceId + url + name`) preservando favoritos/histórico entre
  sincronizações.
- **Sync** (`SyncService`): sincronização manual ou automática ao abrir (fontes
  `enabled && autoRefresh`), com progresso publicado em `iptv:playlist:sync-progress`
  (`SyncPlaylistResult` + barra na UI).
- Diretório de dados: `%APPDATA%\M3UDeck\iptv-data` (compartilhado entre os formatos de
  instalação — ADR-003 §1).

## 6. Segurança

- `spawn(mpvPath, args, { shell: false })` obrigatório — nunca via shell.
- URLs de playlist/stream somente `http:`/`https:`; strings iniciadas por `-` rejeitadas
  (argument injection no `mpv`). Validação de payload nos handlers IPC.
- Renderer isolado: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`;
  superfície única via `window.iptvApi`.
- `openReleasePage` (update Portable) com allowlist `https://github.com/Pedrojhms/m3udeck/releases`.
- Binários externos verificados por SHA-256 antes do uso (`fetch-mpv.mjs` +
  `mpv-manifest.json`; integridade de update via `latest.yml`/SHA-512 do electron-updater).

## 7. Atualização (GitHub Releases)

`UpdateService` (`apps/backend/src/update.ts`, ADR-003 §5):

- **Detecção de modo:** `PORTABLE_EXECUTABLE_FILE` definido → `portable`; senão `nsis`.
- **Checagem:** `GET https://api.github.com/repos/Pedrojhms/m3udeck/releases/latest`
  (tag sem prefixo `v`; body → `releaseNotes`; asset do formato atual com fallback de
  prefixo). Máquina de estados `idle→checking→available/not-available/error`.
- **NSIS:** download via `electron-updater` 6.8.11 (`autoDownload = false`), progresso
  em `UPDATE_STATE_CHANGED`, instalação via `quitAndInstall()` (`downloading→downloaded`).
- **Portable:** `install()` é no-op; `openReleasePage()` abre a Release no navegador.
- **UI:** `UpdateBanner` + `useUpdate` no renderer — banner fixo não bloqueante com ação
  por modo, barra de progresso no NSIS e aviso dispensável em erro de checagem.
- Toda a superfície de rede/updater/navegador é injetável (`UpdateServiceDeps`) — testes
  sem rede nem Electron real.

## 8. Empacotamento e pipeline de release

- **electron-builder 26.18** (`electron-builder.yml` na raiz): dois alvos no mesmo
  build — **NSIS per-user** (`perMachine: false`, artefato `M3UDeck-Setup-<versão>.exe`)
  e **Portable** (`M3UDeck-Portable-<versão>.exe`). `publish: github`
  (`Pedrojhms/m3udeck`). `extraResources`: `resources/bin/mpv/` → `mpv/` e ícones.
- **Staging:** `scripts/release/stage-app.mjs` monta `release-app/` (o diretório `app`
  do builder) com `dist/main.js` + `dist/preload.cjs` + `renderer/` + apenas as deps de
  produção — depois de `npm run build`.
- **mpv bundled:** `scripts/release/fetch-mpv.mjs` baixa o 7z do manifesto
  (`scripts/release/mpv-manifest.json`, exige 7-Zip no PATH/Program Files) e **exige
  verificação SHA-256** de arquivo e exe antes de aceitar o binário em
  `resources/bin/mpv/` (fora do Git).
- **GitHub Actions** (`.github/workflows/release.yml`, trigger de tag `v*.*.*`):
  `npm ci` → gates (`typecheck`, `lint`, `test`) → `fetch-mpv.mjs` →
  `electron-builder --win --publish always` → geração de `SHA256SUMS.txt` → upload na
  Release. Artefatos por release: `M3UDeck-Setup-<versão>.exe`,
  `M3UDeck-Portable-<versão>.exe`, `latest.yml`, `SHA256SUMS.txt`.
- **Política de push/tag:** nenhum `git push` nem tag automática — o primeiro push e a
  tag `v0.1.0 ocorrem apenas com confirmação explícita do usuário no checkpoint.

## 9. Comandos de desenvolvimento e release

A partir da raiz do repositório:

| Comando | Efeito |
| :--- | :--- |
| `npm run dev` | Electron + Vite em dev (`VITE_PORT` por worktree em paralelo) |
| `npm run typecheck` / `npm run lint` | Gates de tipos e lint (contracts primeiro) |
| `npm run test:be` / `npm run test:fe` / `npm test` | Testes Vitest por domínio |
| `npm run build` | Build completo (contracts → backend → frontend) |
| `npm run fetch-mpv` | Baixa e verifica o `mpv.exe` bundled (SHA-256) |
| `npm run stage-app` | Monta `release-app/` a partir dos builds |
| `npx electron-builder --win` | Gera instalador NSIS + Portable em `release/` |