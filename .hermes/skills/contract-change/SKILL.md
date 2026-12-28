---
name: contract-change
description: "Protocolo contract-first para propor, aprovar e versionar alterações em packages/contracts/ usando agy CLI no @tech-lead sem quebrar Backend ou Frontend."
version: 1.1.0
platforms: [windows, linux, macos]
---

# Protocolo de Mudança de Contrato (`packages/contracts/`)

A pasta `packages/contracts/` é de propriedade exclusiva do `@tech-lead`. Implementadores nunca alteram esses arquivos silenciosamente.

## Quando um Implementer precisa de mudança no contrato
1. **Pare antes de improvisar payloads ou canais IPC.**
2. Poste no Group Chat mencionando `@tech-lead` com:
   - **Arquivo afetado:** (ex.: `packages/contracts/src/playlist.ts`)
   - **Problema encontrado:** por que o contrato atual não cobre o caso
   - **Proposta objetiva:** tipo/campo/canal sugerido
   - **Impacto no outro lado:** afeta `@backend-dev`, `@frontend-dev` ou ambos?

## Como o `@tech-lead` executa a mudança (via `agy` CLI)
1. Avalie o impacto em Backend e Frontend e mantenha retrocompatibilidade quando possível.
2. Na raiz do repositório (`main`), gere/atualize o contrato usando o Antigravity CLI:
   ```powershell
   agy -p "Atualize apenas packages/contracts/ para atender: <PROPOSTA>. Mantenha compatibilidade e tipos estritos conforme docs/adr/*." --mode accept-edits --model gemini-4-neon-high --print-timeout 240s
   ```
3. Revise `git diff packages/contracts/`, rode `npm run typecheck` e faça commit limpo (`feat(contracts): ...`).
4. Publique o novo `<commit-sha>` no Group Chat avisando `@backend-dev` e `@frontend-dev` para fazerem `git rebase main` (ou `git merge main`) em suas worktrees antes de seguir.
