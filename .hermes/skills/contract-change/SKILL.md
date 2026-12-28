---
name: contract-change
description: "Protocolo contract-first para propor, aprovar e versionar alterações em packages/contracts/ usando agy CLI no Tech Lead sem quebrar Backend ou Frontend."
version: 1.3.0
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

## Como o Tech Lead executa a mudança (via `agy` CLI)
1. Avalie o impacto em Backend e Frontend e mantenha retrocompatibilidade quando possível.
2. Na raiz do repositório (`F:\Dev\iptv-windows-player`, branch `main`), atualize o contrato via Antigravity CLI:
   ```powershell
   agy -p "Atualize apenas packages/contracts/ para atender: <PROPOSTA>. Mantenha compatibilidade e tipos estritos conforme docs/adr/*." --mode accept-edits --model gemini-4-neon-high --settings "C:\Users\jpedr\AppData\Local\hermes\profiles\tech-lead\agy-tech-lead-settings.json" --print-timeout 240s
   ```
3. Revise `git diff packages/contracts/`, rode `npm run typecheck` e faça commit limpo (`feat(contracts): ...`).
4. Publique o novo `<commit-sha>` no Group Chat avisando os implementadores afetados para fazerem `git rebase main` (ou `git merge main`) em suas worktrees antes de seguir.
