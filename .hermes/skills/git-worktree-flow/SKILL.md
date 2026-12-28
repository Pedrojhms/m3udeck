---
name: git-worktree-flow
description: "Fluxo obrigatório de git worktree no Windows para trabalhar em paralelo sem conflitos entre @backend-dev, @frontend-dev e @tech-lead."
version: 1.0.0
platforms: [windows, linux, macos]
---

# Fluxo de Git Worktree (Windows)

Use esta skill sempre que for criar, operar ou encerrar uma tarefa de implementação em paralelo.

## 1. Criar worktree (Implementers)
A partir da raiz do repositório principal, partindo do commit base/contrato informado pelo `@tech-lead`:

```powershell
git worktree add -b feat/<ticket>-be ..\wt-<ticket>-be <commit-ou-main>
# ou para frontend:
git worktree add -b feat/<ticket>-fe ..\wt-<ticket>-fe <commit-ou-main>
```

- Trabalhe **exclusivamente** dentro da pasta `..\wt-<ticket>-<be|fe>`.
- Nunca edite arquivos na pasta principal (`main`).
- Se o projeto já tiver dependências instaladas e `node_modules` não existir na worktree, rode `npm ci` (ou `npm install`) dentro da worktree antes dos testes.

## 2. Isolamento de Runtime
- **Vite / Dev Server:** defina porta distinta via `VITE_PORT` (ex.: `5174`, `5175`) para não colidir com outra worktree.
- **Testes:** use sempre diretórios temporários (`os.tmpdir()`) e named pipes exclusivos (`\\.\pipe\iptv-test-<pid>-<rand>`). Nunca grave no `userData` real da máquina.

## 3. Gates Antes do Review
Antes de chamar `@reviewer-qa` na DM, rode **na raiz da sua worktree**:

```powershell
git status --short
npm run typecheck
npm run lint
npm run test:be   # ou npm run test:fe
```

Só faça o commit e envie o handoff quando todos os comandos retornarem código `0`.

## 4. Integração e Limpeza (`@tech-lead` apenas)
Após veredito `APPROVED` do `@reviewer-qa`:

```powershell
git checkout main
git merge --no-ff feat/<ticket>-be
npm run typecheck
npm test
git worktree remove ..\wt-<ticket>-be
git branch -d feat/<ticket>-be
```

Se houver worktree órfã sem pasta existente, execute `git worktree prune`.
