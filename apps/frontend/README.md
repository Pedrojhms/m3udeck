# Frontend (`apps/frontend`) — Dono: `@frontend-dev`

Responsável pela interface **React + TypeScript + Vite** do aplicativo Windows:

- **Navegação e Catálogo:** abas *Canais ao vivo*, *Filmes*, *Séries*, *Favoritos*, *Recentes* e *Gerenciar Playlists*, com filtro por `group-title`, busca instantânea e lista virtualizada (10.000+ itens sem travar).
- **Player & Controles:** área de viewport sincronizada com o motor nativo `mpv`, controles customizados (play/pause, seek em VOD, volume/mute, fullscreen, seletor de áudio e legendas, status de buffering/erro e diagnóstico caso `mpv.exe` não esteja instalado).
- **Desacoplamento:** consumir apenas `window.iptvApi` tipado por `@m3udeck/contracts`. Quando o backend ainda estiver em desenvolvimento, usar mocks tipados baseados em `@m3udeck/contracts`.

## Regras
- Nunca alterar `packages/contracts/` diretamente (se precisar mudar contrato, acionar `@tech-lead`).
- Nunca alterar `apps/backend/`.
- Sempre rodar `npm run typecheck`, `npm run lint`, `npm run test:fe` e build do frontend antes de enviar para `@reviewer-qa`.
