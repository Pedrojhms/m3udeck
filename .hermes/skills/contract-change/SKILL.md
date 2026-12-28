---
name: contract-change
description: "Protocolo contract-first para propor, aprovar e versionar alterações em packages/contracts/ sem quebrar Backend ou Frontend."
version: 1.2.0
platforms: [windows, linux, macos]
---

# Protocolo de Mudança de Contrato (`packages/contracts/`)

A pasta `packages/contracts/` é de propriedade exclusiva do Tech Lead. Implementadores nunca alteram esses arquivos silenciosamente.

## Quando um Implementer precisa de mudança no contrato
1. **Pare antes de improvisar payloads ou canais IPC.**
2. Poste no Group Chat mencionando `@tech-lead` com:
   - **Arquivo afetado:** (ex.: `packages/contracts/src/playlist.ts`)
   - **Problema encontrado:** por que o contrato atual não cobre o caso
   - **Proposta objetiva:** tipo/campo/canal sugerido
   - **Impacto no outro lado:** afeta Backend Dev, Frontend Dev ou ambos?

## Como o Tech Lead executa a mudança
1. Avalie o impacto em Backend e Frontend e mantenha retrocompatibilidade quando possível.
2. Atualize `packages/contracts/` diretamente na `main`, revise `git diff packages/contracts/`, rode `npm run typecheck` e faça commit limpo (`feat(contracts): ...`).
3. Publique o novo `<commit-sha>` no Group Chat avisando os implementadores afetados para fazerem `git rebase main` (ou `git merge main`) em suas worktrees antes de seguir.
