# ADR-003: Empacotamento Windows (M3UDeck), Distribuição via GitHub Releases e Atualizações

- **Status:** Proposto — pendente de aprovação no checkpoint humano do Marco 4
- **Dono:** `@tech-lead`
- **Data:** 2026-12-29

## Contexto

M2 e M3 concluídos: o app (Electron Main/Preload em `apps/backend`, renderer React em `apps/frontend`, contratos tipados em `packages/contracts`) está funcional, com reprodução nativa via `mpv.exe` bundled (v0.42.0-5-g55d3feb45), parser streaming e persistência indexada em SQLite para 300k+ itens. O projeto será publicado sob o nome oficial **M3UDeck** no repositório público `https://github.com/Pedrojhms/m3udeck`, exigindo empacotamento Windows (dois formatos de distribuição), pipeline CI/CD e fluxo de atualização de versão.

## Decisão

### 1. Rebranding M3UDeck (superfície pública)

- `productName: "M3UDeck"`, `appId: "io.github.pedrojhms.m3udeck"`, título da janela, textos visíveis da UI, `user-agent` e documentação (`docs/ARCHITECTURE.md`, ADRs, `README.md`).
- Diretório de dados: `app.getPath('userData')` → `%APPDATA%\M3UDeck` após o rebranding, **compartilhado entre NSIS e Portable** (playlists, favoritos, histórico e banco local preservados ao alternar entre formatos). O app está pré-lançamento, portanto não há migração de dados legados.
- Ícones oficiais: `resources/icons/icon.ico` (`win.icon`, NSIS e portable) e `resources/icons/icon.png` (README e janela).
- **Scopes internos:** manter `@iptv/*` (`@iptv/contracts`, `@iptv/backend`, `@iptv/frontend`) e o prefixo `iptv:` dos canais IPC por ora; o rename para `@m3udeck/*` fica como tarefa opcional e isolada após o release, para evitar churn desnecessário no monorepo. (Decisão registrada no checkpoint humano.)

### 2. Empacotamento (electron-builder, x64, dois alvos no mesmo build)

- Configuração via `electron-builder.yml` na raiz do repositório (o diretório `build/` é saída e continua no `.gitignore`).
- **NSIS:** `perMachine: false` (per-user, sem Admin), artefato `M3UDeck-Setup-<versão>.exe`.
- **Portable:** `target: "portable"`, `compression: "normal"` (startup ágil), artefato `M3UDeck-Portable-<versão>.exe`.
- `publish`: `provider: "github"`, `owner: "Pedrojhms"`, `repo: "m3udeck"`.
- `extraResources`: `resources/bin/mpv/` → `mpv.exe` bundled (ordem de descoberta do ADR-001 preservada: caminho do usuário → bundled → PATH).

### 3. Bundling do `mpv.exe` (versão fixada + SHA-256)

- Binários fora do Git (`.gitignore` já cobre `resources/bin/mpv/` e `bin/mpv/`).
- Versão fixada: **mpv v0.42.0-5-g55d3feb45** (shinchiro/mpv-winbuild-cmake, snapshot 2026-11-08, x64).
- Manifesto `scripts/release/mpv-manifest.json` (`url`, `sha256`, `version`); script `scripts/release/fetch-mpv.mjs` baixa para `resources/bin/mpv/` e **exige verificação SHA-256** (falha se não conferir). Usado tanto pelo build de release local quanto pelo workflow do Actions.

### 4. Pipeline GitHub Actions (`.github/workflows/release.yml`)

- `windows-latest`, trigger por tag `v*.*.*`.
- Gates: `npm ci` → `typecheck` → `lint` → `test` → fetch/verificação do mpv → `electron-builder --win --publish always` → GitHub Release com os artefatos: `M3UDeck-Setup-<versão>.exe`, `M3UDeck-Portable-<versão>.exe`, `latest.yml` e `SHA256SUMS.txt`.
- Notas da Release obrigatórias (ambos os formatos checam a mesma Release).
- **Nenhum `git push` nem tag automática** — o primeiro push e a tag só ocorrem após confirmação explícita do usuário no checkpoint.

### 5. Fluxo de atualização

- **NSIS:** `electron-updater` sobre GitHub Releases (`latest.yml`), integridade SHA-512, download + prompt de instalação (`quitAndInstall`).
- **Portable:** detectado via `PORTABLE_EXECUTABLE_FILE` (electron-builder); checa o mesmo endpoint de releases e exibe **aviso in-app** com as notas da release e botão para abrir a Release e baixar o novo .exe — **sem auto-substituição em `%TEMP%`**.
- Endpoint de checagem: `https://api.github.com/repos/Pedrojhms/m3udeck/releases/latest`.
- Novos contratos IPC (`packages/contracts/src/update.ts` + canais `iptv:update:*`): `check`, `get-state`, `install` (NSIS), `open-release` (Portable, allowlist GitHub) e evento `update:state-changed`; novo namespace `update` em `IptvBridgeApi`.

## Consequências

- Dois artefatos por release a partir de um único build; dados compartilhados entre os formatos.
- O contrato `update` exige implementação no backend (Main/Preload) e no frontend (aviso in-app) antes do primeiro release com tag.
- Scopes internos `@iptv/*` permanecem até decisão de rename opcional.
- SmartScreen: executáveis sem assinatura exibem o aviso padrão do Windows — registrado no README.
