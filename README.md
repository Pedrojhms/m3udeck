# M3UDeck

Player desktop para **Windows** de playlists **M3U / M3U8** (Extended M3U), com
reprodução nativa via [mpv](https://mpv.io). Cadastre listas por URL remota ou arquivo
local, organize o catálogo em **Canais ao vivo**, **Filmes** e **Séries**, marque
**Favoritos** e retoma de onde parou em **Recentes**. Suporta listas grandes (300k+
entradas) e formatos de stream difíceis para players de navegador: **H.265/HEVC, HLS,
MPEG-TS**, múltiplas faixas de áudio/legenda e headers HTTP (`User-Agent`, `Referer`).

![M3UDeck](resources/icons/icon.png)

## Recursos

- 📡 **Canais ao vivo**, 🎬 **Filmes**, 📺 **Séries** — classificação automática por
  grupo e nome (padrões `S01E01`, VOD, extensões), com agrupamento de episódios.
- ★ **Favoritos** e 🕘 **Recentes/Histórico** — preservados entre sincronizações da lista.
- 🗂 **Gerenciar Playlists** — múltiplas fontes (URL HTTP/HTTPS ou arquivo `.m3u`/`.m3u8`),
  atualização manual ou automática ao abrir, com barra de progresso de sincronização.
- 📦 **Listas grandes** — parser streaming + catálogo indexado em SQLite: 300k+ entradas
  sem travar a interface (busca e listagem virtualizadas e paginadas).
- ▶️ **Reprodução nativa mpv** — H.265, HLS, MPEG-TS, AAC/AC3/EAC3; controles na própria
  interface (play/pause, seek, volume, seleção de faixa, mudo).
- 🔄 **Atualização integrada** — aviso in-app quando há nova versão no GitHub Releases
  (auto-update no instalador; abertura da página de release no formato portátil).

## Download & Instalação no Windows

Baixe o arquivo da versão mais recente em
[GitHub Releases](https://github.com/Pedrojhms/m3udeck/releases) e escolha **uma** das
duas opções:

| Opção | Arquivo | Como instalar |
| :--- | :--- | :--- |
| **Instalador (NSIS, per-user)** | `M3UDeck-Setup-<versão>.exe` | Execute e siga o assistente. Instala sem admin (por usuário), com atalho na área de trabalho e diretório de instalação escolhevél. |
| **Portátil (executável único)** | `M3UDeck-Portable-<versão>.exe` | Não instala nada — basta executar o `.exe` em qualquer pasta. |

**Verificação de integridade:** baixe também o `SHA256SUMS.txt` da Release e confira os
hashes dos arquivos (PowerShell: `Get-FileHash <arquivo> -Algorithm SHA256`).

**Seus dados:** playlists, favoritos, histórico e catálogo ficam em
`%APPDATA%\M3UDeck` e são **compartilhados entre os dois formatos** — você pode alternar
entre instalador e portátil sem perder nada.

**Atualização:** o app checa o GitHub Releases ao iniciar. No formato instalador, o
download e a instalação são feitos pelo próprio app (com progresso); no portátil, você
recebe um aviso com as notas da versão e um botão para abrir a Release e baixar o novo
`.exe`.

> **SmartScreen:** os executáveis ainda não são assinados digitalmente. Na primeira
> execução, o Windows pode exibir o aviso padrão do SmartScreen — clique em **Mais
> informações** → **Executar assim mesmo**.

## Uso rápido

1. Abra o **Gerenciar Playlists** e adicione uma fonte: cole a URL de uma lista
   `.m3u`/`.m3u8` remota ou selecione um arquivo local.
2. Sincronize a fonte (manual ou automaticamente ao abrir) — o catálogo é classificado
   em Canais, Filmes e Séries conforme os grupos da lista.
3. Clique em qualquer item para reproduzir; use os controles do player para seek,
   volume, faixa de áudio/legenda e favoritos.

## Desenvolvimento

Pré-requisitos: **Node.js 22+**, npm e **7-Zip** (necessário apenas para baixar o
`mpv.exe` bundled com verificação SHA-256).

```bash
npm install          # dependências do monorepo (workspaces)
npm run dev          # Electron + Vite em modo desenvolvimento
npm run typecheck    # checagem de tipos (contracts + apps)
npm run lint         # ESLint
npm test             # testes (test:be / test:fe)
npm run build        # build completo
npm run fetch-mpv    # baixa e verifica o mpv.exe bundled (SHA-256)
npm run stage-app    # monta release-app/ para o empacotamento
npx electron-builder --win   # gera instalador NSIS + Portable em release/
```

Documentação técnica:

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — arquitetura consolidada (processos
  Electron, contratos IPC, motor mpv, persistência, segurança, release).
- [`docs/adr/001-stack-electron-mpv.md`](docs/adr/001-stack-electron-mpv.md) — stack e
  integração com o mpv.
- [`docs/adr/002-m3u-playlist-model.md`](docs/adr/002-m3u-playlist-model.md) — modelo de
  playlists, categorização e cache.
- [`docs/adr/003-empacotamento-windows-e-atualizacoes.md`](docs/adr/003-empacotamento-windows-e-atualizacoes.md) —
  empacotamento, distribuição e atualizações.

## Aviso

O M3UDeck é **apenas um player genérico de playlists M3U/M3U8 fornecidas pelo
usuário**. O aplicativo não hospeda, não distribui e não acompanha nenhum conteúdo ou
lista — as URLs e arquivos adicionados são de responsabilidade de quem os cadastra.