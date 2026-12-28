---
name: pr-review-checklist
description: "Checklist técnico e de segurança para Reviewer & QA revisar entregas via Claude Code CLI (somente leitura) em Electron + mpv + M3U8."
version: 1.3.0
platforms: [windows, linux, macos]
---

# Checklist de Revisão e QA (Electron + `mpv` + M3U8)

Use esta skill em toda revisão de entrega. Classifique cada falha estritamente como **`BLOCKER`** (impede aprovação) ou **`NITPICK`** (opcional).

## 1. Processo & Escopo (BLOCKER se violado)
- [ ] A entrega altera **apenas** arquivos dentro do escopo permitido na spec (`apps/backend/` ou `apps/frontend/`).
- [ ] Não houve alteração não autorizada em `packages/contracts/`, `.hermes.md` ou `docs/adr/`.
- [ ] Todos os critérios de aceite da spec do Tech Lead estão cobertos e verificáveis.
- [ ] Comandos reais executados pelo reviewer na branch/commit revisado (`git diff main...HEAD`, `npm run typecheck`, `npm run lint`, testes/build) passaram com código `0`.

## 2. Segurança Windows + Electron + `mpv` (BLOCKER se violado)
- [ ] `BrowserWindow` usa `contextIsolation: true`, `nodeIntegration: false` e `sandbox: true`.
- [ ] `preload` expõe apenas métodos tipados de `IptvBridgeApi` (nunca expõe `ipcRenderer` cru).
- [ ] Toda chamada a `mpv` usa `spawn(..., { shell: false })` — nunca `exec` nem concatenação de string de comando.
- [ ] URLs vindas de playlists remotas passam por allowlist (`http:` / `https:`) e rejeitam valores iniciados por `-` (proteção contra argument injection no `mpv` e `file://` injetado).
- [ ] Processo filho `mpv` é encerrado em erros e no fechamento do app (`before-quit` / `window-all-closed`), sem deixar processo zumbi.
- [ ] Headers HTTP (`user-agent`, `referrer`) vindos de `#EXTVLCOPT` são sanitizados contra `\r`, `\n` e injeção de flags.

## 3. Qualidade de M3U / M3U8 & Performance
- [ ] Parser tolera UTF-8 BOM, quebras de linha Windows (`\r\n`), linhas vazias, atributos com/sem aspas e linhas malformadas (contabilizando `warningsCount` sem crashar).
- [ ] IDs dos itens são determinísticos entre re-sincronizações para preservar favoritos e histórico.
- [ ] Listas grandes (10.000+ itens) não travam o Main nem o Renderer (paginação/filtro eficiente + lista virtualizada na UI).
- [ ] Ausência de `mpv.exe` retorna estado `missing_binary` tratável pela UI (sem exceção não tratada).

## 4. Execução via Claude Code CLI (`@reviewer-qa`)
Execute a partir da **raiz da worktree** em revisão (modo somente leitura, sem histórico acumulado):

```bash
claude -p "Revise o diff desta branch contra main seguindo .hermes.md, docs/adr/* e .hermes/skills/pr-review-checklist/SKILL.md. Spec: <RESUMO_DA_SPEC>. Separe BLOCKER de NITPICK com arquivo:linha e emita veredito APPROVED ou CHANGES_REQUESTED." --tools "Read,Grep,Glob,Bash" --permission-mode dontAsk --allowedTools "Read,Grep,Glob,Bash(git log *),Bash(git diff *),Bash(git show *),Bash(git status*),Bash(npm run *),Bash(npm test*)" --no-session-persistence < /dev/null
```

- Nunca adicione `Edit`, `Write` ou `--dangerously-skip-permissions`.
- Se o `claude` falhar (quota/auth/erro de execução), reporte o erro bruto e não aprove a entrega.

## 5. Saída Obrigatória
Emita sempre o veredito no formato do `.hermes.md` (`APPROVED`, `CHANGES_REQUESTED` ou `ESCALATED` na 3ª rodada), anexando o SHA revisado e a saída resumida dos comandos realmente executados.
