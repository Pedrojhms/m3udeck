# Deploy do gateway M3UDeck

Stack de produção: gateway headless (`@m3udeck/gateway`) atrás de um Caddy
com HTTPS automático. Alvo: VM `m3udeck-gateway` (Ubuntu 24.04, Docker +
Compose), diretório `/opt/m3udeck`.

Arquivos:

- `Dockerfile` — imagem multi-stage Node 22 LTS, só contracts+core+gateway+express, usuário não-root, HEALTHCHECK em `/api/v1/health`.
- `docker-compose.yml` — serviço `gateway` (rede interna apenas, `expose: 8787`, volume `/data`, `mem_limit: 512m`) + serviço `caddy` (público 80/443, volumes persistentes).
- `Caddyfile` — domínio via `${M3UDECK_DOMAIN}`, `reverse_proxy gateway:8787`, upload em streaming até 150 MB, Let's Encrypt automático.
- `.env.example` — modelo do `.env`.

A imagem é publicada em `ghcr.io/pedrojhms/m3udeck-gateway` pelo workflow
`.github/workflows/gateway-image.yml` (tags `latest` na main, `sha-<curto>` em
todo push, versão semver em tags `v*`).

## Primeiro deploy

```bash
ssh m3udeck-gateway
sudo mkdir -p /opt/m3udeck && cd /opt/m3udeck

# 1. Arquivos da stack (Caddyfile, docker-compose.yml) + .env
cp /caminho/para/repo/deploy/gateway/{Caddyfile,docker-compose.yml} .
cp .env.example .env
nano .env   # defina M3UDECK_DOMAIN com o domínio da VM (DuckDNS)

# 2. Sobe a stack
docker compose up -d

# 3. Token Bearer (gerado uma vez e persistido no volume /data)
docker compose logs gateway | grep 'Token Bearer'
# ou, a qualquer momento:
docker compose exec gateway cat /data/gateway-token
```

O Caddy emite o certificado na primeira requisição ao domínio (DNS já deve
apontar para a VM — DuckDNS roda em cron).

## Uso (curl)

```bash
BASE=https://$M3UDECK_DOMAIN/api/v1
TOKEN=token-impresso-no-passo-3

# Health (público) e info (autenticado)
curl "$BASE/health"
curl -H "Authorization: Bearer $TOKEN" "$BASE/info"

# Adicionar fonte: edite o sources.json do volume (v1 não expõe POST /sources)
docker compose exec gateway sh -c 'cat >> /data/sources.json <<EOF
[{"id":"src-1","name":"Minha playlist","kind":"url","location":"https://exemplo.com/playlist.m3u8","categoryHint":"auto","enabled":true,"autoRefresh":false,"lastSyncedAt":null,"itemCount":0,"lastError":null}]
EOF'

# Sincronizar e ver o catálogo
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/sources/src-1/sync"
curl -H "Authorization: Bearer $TOKEN" "$BASE/catalog?limit=20"

# Reproduzir um item (stream direto)
curl -H "Authorization: Bearer $TOKEN" "$BASE/stream/<id>"
```

## Atualização

```bash
cd /opt/m3udeck
docker compose pull && docker compose up -d
```

O volume `gateway-data` preserva token, fontes e catálogo entre atualizações.