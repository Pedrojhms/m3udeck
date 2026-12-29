# ADR-003: Empacotamento Windows (M3UDeck), Distribuição via GitHub Releases e Atualizações

- **Status:** Aceito — aprovado no checkpoint humano do Marco 4 (2026-12-29); implementação concluída (M4-REL-BE, M4-REL-FE, M4-PKG)
- **Dono:** `@tech-lead`
- **Data:** 2026-12-29

## Contexto

M2 e M3 concluídos: o app (Electron Main/Preload em `apps/backend`, renderer React em `apps/frontend`, contratos tipados em `packages/contracts`) está funcional, com reprodução nativa via `mpv.exe` bundled (v0.42.0-5-g55d3feb45), parser streaming e persistência indexada em SQLite para 300k+ itens. O projeto será publicado sob o nome oficial **M3UDeck** no repositório público `https://github.com/Pedrojhms/m3udeck`, exigindo empacotamento Windows (dois formatos de distribuição), pipeline CI/CD e fluxo de atualização de versão.

## Decisão

### 1. Rebranding M3UDeck (superfície pública)

- `productName: "M3UDeck"`, `appId: "io.github.pedrojhms.m3udeck"`, título da janela, textos visíveis da UI, `user-agent` e documentação (`docs/ARCHITECTURE.md`, ADRs, `README.md`).
- Diretório de dados: `app.getPath('userData')` → `%APPDATA%\M3UDeck` após o rebranding, **compartilhado entre NSIS e Portable** (playlists, favoritos, histórico e banco local preservados ao alternar entre formatos). O app está pré-lançamento, portanto não há migração de dados legados. Implementado em `main.ts` com `app.setName('M3UDeck')` + `app.setPath('userData', ...)` antes de qualquer leitura de dados.
- Ícones oficiais: `resources/icons/icon.ico` (`win.icon`, NSIS e portable) e `resources/icons/icon.png` (README e janela).
- **Scopes internos:** renomeados para `@m3udeck/*` (`@m3udeck/contracts`, `@m3udeck/backend`, `@m3udeck/frontend`) — decidido no checkpoint humano (2026-12-29); o prefixo `iptv:` dos canais IPC e a global key `iptvApi` são mantidos.

### 2. Empacotamento (electron-builder, x64, dois alvos no mesmo build)

- Configuração via `electron-builder.yml` na raiz do repositório (o diretório `build/` é saída e continua no `.gitignore`). electron-builder **26.x**.
- **NSIS:** `perMachine: false` (per-user, sem Admin), `oneClick: false`, diretório de instalação escolhevél, artefato `M3UDeck-Setup-<versão>.exe`.
- **Portable:** `target: "portable"`, `compression: "normal"` (startup ágil), artefato `M3UDeck-Portable-<versão>.exe`.
- `publish`: `provider: "github"`, `owner: "Pedrojhms"`, `repo: "m3udeck"`.
- `extraResources`: `resources/bin/mpv/` → `mpv.exe` bundled (ordem de descoberta do ADR-001 preservada: caminho do usuário → bundled → PATH) e ícones.
- **Staging:** o diretório `app` do builder (`release-app/`) é montado por `scripts/release/stage-app.mjs` a partir dos artefatos de build (`apps/backend/dist` main+preload, `apps/frontend/dist` renderer e apenas as deps de produção dos workspaces). O `main.ts` empacotado carrega o renderer de `app.getAppPath()/renderer/index.html`.

### 3. Bundling do `mpv.exe` (versão fixada + SHA-256)

- Binários fora do Git (`.gitignore` já cobre `resources/bin/mpv/` e `bin/mpv/`).
- Versão fixada: **mpv v0.42.0-5-g55d3feb45** (shinchiro/mpv-winbuild-cmake, snapshot 20261108, x86_64-v3).
- Manifesto `scripts/release/mpv-manifest.json` (`url`, `archiveSha256`, `files` com SHA-256 de `mpv.exe` e `d3dcompiler_43.dll`); script `scripts/release/fetch-mpv.mjs` (requer 7-Zip no PATH ou em Program Files) baixa o 7z para `resources/bin/mpv/` e **exige verificação SHA-256** do arquivo e do exe (falha se não conferir). Usado tanto pelo build de release local quanto pelo workflow do Actions.

### 4. Pipeline GitHub Actions (`.github/workflows/release.yml`)

- `windows-latest`, trigger por tag `v*.*.*`.
- Gates: `npm ci` → `typecheck` → `lint` → `test` → fetch/verificação do mpv → `electron-builder --win --publish always` → GitHub Release com os artefatos: `M3UDeck-Setup-<versão>.exe`, `M3UDeck-Portable-<versão>.exe`, `latest.yml` e `SHA256SUMS.txt` (gerado com `sha256sum` e anexado via `gh release upload`).
- Notas da Release obrigatórias (ambos os formatos checam a mesma Release).
- **Nenhum `git push` nem tag automática** — o primeiro push e a tag só ocorrem após confirmação explícita do usuário no checkpoint.

### 5. Fluxo de atualização

- **NSIS:** `electron-updater` (6.8.11) sobre GitHub Releases (`latest.yml`), integridade SHA-512, download com `autoDownload = false` + prompt de instalação (`quitAndInstall()`), progresso publicado no evento de estado.
- **Portable:** detectado via `PORTABLE_EXECUTABLE_FILE` (electron-builder); checa o mesmo endpoint de releases e exibe **aviso in-app** com as notas da release e botão para abrir a Release e baixar o novo .exe — **sem auto-substituição em `%TEMP%`** (`install()` é no-op).
- Endpoint de checagem: `https://api.github.com/repos/Pedrojhms/m3udeck/releases/latest` (tag sem prefixo `v`; body → `releaseNotes`; asset do formato atual com fallback de prefixo).
- Novos contratos IPC (`packages/contracts/src/update.ts` + canais `iptv:update:*`): `check`, `get-state`, `install` (NSIS), `open-release` (Portable, allowlist `https://github.com/Pedrojhms/m3udeck/releases`) e evento `update:state-changed`; novo namespace `update` em `IptvBridgeApi`.
- Implementação: `UpdateService` em `apps/backend/src/update.ts` (detecção de modo, máquina de estados `idle→checking→available/not-available/error` → `downloading→downloaded` no NSIS; superfície de rede/updater/navegador injetável para testes sem rede) e no renderer `UpdateBanner` + hook `useUpdate` (banner fixo não bloqueante, ação por modo, barra de progresso, aviso dispensável em erro).

## Consequências

- Dois artefatos por release a partir de um único build; dados compartilhados entre os formatos.
- O contrato `update` foi implementado no backend (Main/Preload) e no frontend (aviso in-app) antes do primeiro release com tag.
- Scopes internos renomeados para `@m3udeck/*` (decisão do checkpoint humano de 2026-12-29); prefixo `iptv:` dos canais mantido.
- SmartScreen: executáveis sem assinatura exibem o aviso padrão do Windows — registrado no README.
- Build local validado (M4-PKG): `M3UDeck-Setup-0.1.0.exe`, `M3UDeck-Portable-0.1.0.exe` e `latest.yml` com `SHA256SUMS.txt` gerados em `release/`.