# ADR-004: Core Desacoplado + Camada Gateway/BFF Multiplataforma

- **Status:** Aceito — aprovado no checkpoint humano do Marco 6 (2026-12-30)
- **Dono:** `@tech-lead`
- **Data:** 2026-12-30

## Contexto

O app Windows (M3UDeck) está consolidado após o Marco 5 (release `v0.2.0` publicada): Electron Main/Preload em `apps/backend`, renderer React em `apps/frontend`, contratos tipados em `packages/contracts`, reprodução nativa via `mpv.exe` bundled e catálogo persistido em SQLite + FTS5 para 500k+ itens. O plano de produto inclui um app Mobile em repositório separado (`m3udeck-mobile`, Android/iOS) e, futuramente, Smart TVs — todos precisando consumir a mesma biblioteca (playlists, catálogo, favoritos, histórico e streams) sem reimplementar o domínio nem expor o Electron.

## Decisão

### 1. Core desacoplado (`packages/core`, pacote `@m3udeck/core`)

Extrair de `apps/backend` todo o núcleo de domínio, sem qualquer dependência de Electron (`app`, `BrowserWindow`, `dialog`):

- `parser/` (M3U/M3U8 streaming), `Store` (SQLite + FTS5), `SyncService`, `CatalogService`, `PlaylistService` e `ids.ts`.
- `PlaylistService` perde o acoplamento a `electron.dialog`: diálogos viram injeção de dependência (o Desktop injeta a implementação; testes e o futuro modo headless injetam stubs).
- Testes 100% independentes de Electron; o Desktop continua consumindo o mesmo Core localmente.
- O Core **não** conhece rede nem HTTP — só domínio e persistência.

### 2. Camada Gateway/BFF local opcional (`packages/gateway`, pacote `@m3udeck/gateway`)

Servidor HTTP+JSON (Express 4) na rede local que expõe o Core:

- **Opt-in:** desligado por padrão; ativável nas Configurações do Desktop ("Compartilhar biblioteca na rede local"). Porta configurável (padrão `8787`), bind consciente de firewall.
- **Modo servidor headless opcional:** mesma imagem sem UI, para rodar só o gateway.
- **Segurança LAN obrigatória:** autenticação via token local `crypto.randomBytes(32).hex`, gerado/rotacionável nas Configurações; aceito **somente** via header `Authorization: Bearer <token>` — nunca em query string, nunca em log. QR Code + URL local exibidos no frontend para pareamento do app Mobile.
- **Proibido expor pela rede:** `file://`, leitura arbitrária de disco, caminhos absolutos do Windows e credenciais.
- **Sanitização na fronteira da LAN:** `location` de qualquer fonte que não seja http(s) vira string vazia (o Desktop conhece o caminho; a LAN nunca vê); credenciais `user:pass@` são removidas de URLs http(s); mensagens livres (`lastError` de fontes, `error` de jobs de sync) passam por redação — ocorrências **literais** do caminho conhecido da fonte e de `tmpdir()`/`homedir()` (mensagens do core interpolam o caminho cru, que pode conter espaços/delimitadores), conteúdo entre aspas que começa por drive/UNC/`/`, `file://` e caminhos absolutos Windows/UNC/POSIX viram `[caminho]`.
- **Decisão consciente (limite conhecido):** credenciais em query string (padrão Xtream — `get.php?username=…&password=…`) permanecem visíveis no `location` http(s) de fontes; a redação de query string fica como follow-up. Delimitadores da redação de caminhos: parênteses e apóstrofo encerram o caminho (a cauda relativa que sobra não identifica usuário/máquina); drive letter colado a letra de palavra (`arquivoC:\x`) não é redigido (o lookbehind alfabético protege `http:`/`https:`).
- **API REST versionada** `/api/v1/...` com perfil BFF via query `?profile=desktop|mobile|tv` — projeção enxuta nos perfis `mobile`/`tv`.
- Endpoints: `GET /api/v1/health` (sem auth), `GET /api/v1/info`, `GET /api/v1/sources`, `POST /api/v1/sources/:id/sync` (202 + job, progresso em `GET /api/v1/jobs/:id`), `GET /api/v1/catalog` (paginado — `limit` padrão 100, máx 500, `offset`; filtros `search` (FTS5), `category`, `groupTitle`, `sourceId`, `favoritesOnly`, `recentOnly`; resposta `{ items, total, limit, offset }`), `GET /api/v1/catalog/groups`, `POST /api/v1/catalog/:id/favorite` (body `{ favorite }` → item atualizado), `PUT /api/v1/history/:id` (body `{ lastWatchedAt, lastPositionSec? }` — "continuar assistindo" sincronizado Windows↔Mobile) e `GET /api/v1/stream/:id` (URL + metadados/headers para Direct Play; ponto de extensão limpo para futuro proxy/remux de headers/codecs para iOS/TV).
- Erros: `{ error: { code, message } }` com codes `unauthorized | not_found | bad_request | rate_limited | internal`. Todas as rotas exceto `/health` exigem Bearer.

### 3. Contrato oficial para o futuro repo Mobile

`docs/openapi/v1.yaml` é a especificação formal da API v1 e o contrato oficial quando o repositório `m3udeck-mobile` for iniciado. Mudanças de contrato passam por ADR + versionamento (`/api/v1`, `/api/v2` só quebra compatibilidade).

## Consequências

- Desktop ganha opt-in de rede com custo zero quando desligado.
- O Mobile consome um contrato estável e versionado, sem conhecer o domínio Windows.
- Favoritos e histórico sincronizados Windows↔Mobile via API.
- Superfície LAN controlada por token somente-header + projeção enxuta por perfil.
- Core testável sem Electron; o modo headless reutiliza o mesmo pacote gateway.