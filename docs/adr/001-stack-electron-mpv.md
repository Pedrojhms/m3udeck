# ADR-001: Stack Windows Electron + TypeScript + React + Motor Nativo `mpv`

- **Status:** Aceito
- **Dono:** `@tech-lead`

## Contexto

Precisamos de um aplicativo desktop nativo para Windows capaz de ler e reproduzir playlists Extended M3U / M3U8 (Canais ao vivo, Filmes e Séries). Streams IPTV brasileiros frequentemente combinam HLS (`.m3u8`), MPEG-TS (`.ts`), MP4/MKV, codecs H.264/H.265 (HEVC), áudio AAC/AC3/EAC3, múltiplas faixas de áudio/legenda e headers HTTP específicos (`User-Agent`, `Referer`). O player HTML5 nativo do Chromium (`<video>`) falha em grande parte desses formatos.

## Decisão

1. **Shell e UI:** Electron + TypeScript (`strict: true`) + React + Vite.
   - `apps/backend/`: Electron Main + Preload + serviços de domínio (parser M3U, sincronizador HTTP sem CORS, persistência local, controlador `mpv`).
   - `apps/frontend/`: UI React isolada (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`), comunicando-se exclusivamente via `window.iptvApi` definido em `packages/contracts/`.
2. **Motor de vídeo nativo (`mpv`) atrás de `IPlayerEngine`:**
   - Na v1, integrar **`mpv.exe`** como processo filho controlado pelo backend via **JSON IPC Named Pipe** (`\\.\pipe\iptv-player-mpv-<pid>-<seq>`) e embutido na janela do app via **`--wid=<HWND>`** usando uma viewport dedicada (child `BrowserWindow` / bounds sincronizados por IPC), com `hwdec=auto-safe` e `osc=no` (controles feitos no React).
   - **Por que `mpv.exe` + JSON IPC em vez de addon C++ (`node-gyp`) na v1:** evita dependência de Visual Studio Build Tools / ABI do Electron no Windows, mantém 100% do código em TypeScript, é trivial de testar com mocks do pipe e garante suporte imediato a HEVC/MPEG-TS/AC3.
   - **Evolução futura:** toda a lógica de reprodução fica atrás da interface `IPlayerEngine`, permitindo trocar ou adicionar backend `libmpv-2.dll` (shared texture) no futuro sem impactar o frontend nem os contratos.
3. **Descoberta do binário `mpv.exe`:**
   - Ordem de busca: (1) caminho configurado pelo usuário, (2) binário empacotado em `resources/bin/mpv/mpv.exe`, (3) `mpv.exe` no `PATH` do Windows.
   - Se `mpv.exe` não for encontrado, o backend reporta estado estruturado (`PlayerState.status: 'missing_binary'` e `EngineDiagnostics.status: 'missing_binary'`) para a UI orientar o usuário claramente — sem crash silencioso.

## Requisitos de Segurança
- Sempre iniciar `mpv` com `spawn(mpvPath, args, { shell: false })`.
- Nunca aceitar URLs iniciadas por `-` ou esquemas fora da allowlist (`http:`, `https:`, ou arquivo local importado explicitamente).
- Sempre encerrar o processo `mpv` filho ao fechar a janela (`before-quit` / `window-all-closed`) para não deixar processos zumbis no Windows.

## Notas de implementação (M2–M4)

- Os comandos de IPC do mpv usam a forma **array** (`['loadfile', url, 'replace']`,
  `['observe_property', id, prop]`, `['seek', start, 'absolute']` pós-loadfile para
  posição inicial): o bundle mpv v0.42 rejeita a forma objeto `{name:...}` e opções no
  `loadfile`.
- A versão do binário bundled é fixada e verificada por SHA-256 em
  `scripts/release/mpv-manifest.json` (ADR-003 §3); a ordem de descoberta acima não
  mudou.