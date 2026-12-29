# Backend (`apps/backend`) — Dono: `@backend-dev`

Responsável pelo processo **Electron Main**, script **Preload** e toda a camada de serviços em Node/TypeScript:

- **Parser M3U / M3U8:** suporte a `#EXTM3U`, `#EXTINF`, `tvg-id`, `tvg-logo`, `group-title`, `#EXTGRP`, `#EXTVLCOPT` (headers HTTP), UTF-8 BOM/CRLF e classificação (`live` | `movie` | `series`).
- **Sync & Persistência:** download de playlists remotas (sem CORS), importação de `.m3u`/`.m3u8` locais, cache persistente em `userData`, favoritos, histórico e busca/filtro paginado.
- **Motor Nativo (`mpv`):** controlador implementando `IPlayerEngine` via `mpv.exe` + JSON IPC Named Pipe (`\\.\pipe\...`) + `--wid=<HWND>` (viewport sincronizado), `shell: false`, validação estrita de URLs/argumentos e encerramento limpo ao fechar o app.
- **IPC Bridge (`preload`):** expor somente a API definida em `@m3udeck/contracts` (`IptvBridgeApi`).

## Regras
- Nunca alterar `packages/contracts/` diretamente (se precisar mudar contrato, acionar `@tech-lead`).
- Nunca alterar `apps/frontend/`.
- Sempre rodar `npm run typecheck`, `npm run lint` e `npm run test:be` antes de enviar para `@reviewer-qa`.
