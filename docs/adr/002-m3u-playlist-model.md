# ADR-002: Modelo de Playlists Extended M3U/M3U8, Categorização e Cache Local

- **Status:** Aceito
- **Dono:** `@tech-lead`

## Contexto

Playlists públicas de IPTV (como listas M3U/M3U8 com múltiplos arquivos de Canais, Filmes e Séries) podem conter milhares de entradas, URLs instáveis, metadados inconsistentes (`group-title`, `tvg-logo`, `tvg-id`, `#EXTVLCOPT`) e atualizações frequentes via URLs raw (ex.: GitHub) ou arquivos locais.

## Decisão

1. **Gerenciamento multi-playlist genérico:**
   - O aplicativo suporta cadastrar N fontes de playlist (URL remota HTTP/HTTPS ou arquivo local `.m3u`/`.m3u8`), com atualização manual e opção de atualização automática ao abrir o app.
   - Nenhuma URL de terceiros fica hardcoded como obrigatória no código-fonte: fontes iniciais podem ser cadastradas pelo usuário ou importadas via presets opcionais na interface.
2. **Parser Extended M3U tolerante a falhas:**
   - Suportar `#EXTM3U`, `#EXTINF:<duracao> [atributos],<titulo>`, `#EXTGRP:<grupo>`, `#EXTVLCOPT:http-user-agent=<ua>`, `#EXTVLCOPT:http-referrer=<ref>` e variações de aspas/UTF-8 BOM/CRLF (comuns no Windows).
   - Linhas malformadas ou comentários desconhecidos devem ser ignorados com contabilização de avisos (`warningsCount`), nunca quebrando o carregamento da lista inteira.
   - Deduplicação estável por ID determinístico (hash de `sourceId + url + name`) para preservar favoritos e histórico entre re-sincronizações.
3. **Classificação automática (`live` | `movie` | `series`):**
   - Classificar itens em `live` (Canais), `movie` (Filmes) ou `series` (Séries) combinando:
     1. Tipo padrão escolhido para a fonte (ex.: `auto`, `live`, `movie`, `series`);
     2. Heurística sobre `group-title` e nome do item (ex.: padrões `S01E01`, `T01E01`, palavras-chave `Séries`/`Series`, `Filmes`/`VOD`/`Movies`, extensões `.mp4`/`.mkv` vs `.m3u8`/`.ts`).
   - Para séries, extrair opcionalmente `seriesName`, `season` e `episode` quando o padrão existir, permitindo agrupar episódios na UI.
4. **Persistência e Performance:**
   - Salvar catálogo sincronizado, favoritos, histórico (último canal/posição) e preferências no diretório `app.getPath('userData')` (em SQLite ou armazenamento estruturado em JSON/NDJSON gerenciado pelo backend).
   - Consultas de listagem/busca devem suportar paginação/filtro eficiente para listas com 10.000+ itens sem travar a UI (e a lista no React deve usar virtualização).

## Evolução (M3 — escala 300k+)

A decisão 4 foi concretizada no Marco 3 com os seguintes desdobramentos (sem alterar a
decisão original):

- **Parser streaming:** a leitura do arquivo é incremental (`apps/backend/src/parser/`) —
  listas de dezenas de MB / centenas de milhares de entradas nunca são carregadas
  inteiras em memória.
- **SQLite como backend primário:** o `Store` usa `node:sqlite` para catálogo, favoritos,
  histórico e preferências, com **fallback NDJSON legado** (mesma API) quando o runtime
  não expõe `node:sqlite`. O legado também opera em streaming (sem `loadItems()` por
  operação).
- **Indexação e consultas paginadas:** queries de catálogo, grupos e busca por id com
  paginação e heap determinístico, validadas por testes de escala com 300k+ itens
  (smoke de heap incluído).
- **Progresso de sincronização:** evento `iptv:playlist:sync-progress` + barra na UI
  para sincronizações longas.