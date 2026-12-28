---
name: contract-change
description: "Protocolo contract-first para propor, aprovar e versionar alterações em packages/contracts/ sem quebrar Backend ou Frontend."
version: 1.0.0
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

## Como o `@tech-lead` executa a mudança
1. Avalia impacto em Backend e Frontend e mantém retrocompatibilidade quando possível.
2. Atualiza `packages/contracts/` na `main` (ou branch de contrato), roda `npm run typecheck` e faz commit limpo (`feat(contracts): ...`).
3. Publica o novo `<commit-sha>` no Group Chat avisando `@backend-dev` e `@frontend-dev` para fazerem `git rebase main` (ou `git merge main`) em suas worktrees antes de seguir.
