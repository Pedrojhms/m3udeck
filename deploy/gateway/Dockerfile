# syntax=docker/dockerfile:1
#
# Imagem do gateway headless (ADR-004): só @m3udeck/contracts + @m3udeck/core
# + @m3udeck/gateway + express. Zero Electron/React/mpv.
#
# Estágio 1 (build): npm ci + tsc dos três packages.
# Estágio 2 (deps): node_modules de produção só com express (runtime mínimo).
# Estágio 3 (runtime): node:22-alpine, usuário não-root, dados em /data.

FROM node:22-alpine AS build
WORKDIR /repo

# Manifests primeiro para aproveitar o cache de camadas do npm ci.
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/core/package.json packages/core/
COPY packages/gateway/package.json packages/gateway/
COPY apps/backend/package.json apps/backend/
COPY apps/frontend/package.json apps/frontend/
RUN npm ci --ignore-scripts

COPY . .
RUN npm run build:contracts && npm run build:core && npm run build:gateway

# node_modules de produção apenas com as dependências runtime do gateway.
FROM node:22-alpine AS deps
WORKDIR /rt
COPY deploy/gateway/package.runtime.json ./package.json
RUN npm install --omit=dev --ignore-scripts

FROM node:22-alpine
ENV NODE_ENV=production \
    M3UDECK_DATA_DIR=/data \
    M3UDECK_GATEWAY_HOST=0.0.0.0 \
    M3UDECK_GATEWAY_PORT=8787
WORKDIR /app

RUN addgroup -S gateway && adduser -S -G gateway gateway \
    && mkdir -p /data \
    && chown -R gateway:gateway /app /data \
    # npm não é necessário em runtime — removido por superfície de ataque.
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Dependências de produção (express e transitivas).
COPY --from=deps --chown=gateway:gateway /rt/node_modules ./node_modules

# Os três packages da imagem, com dist compilado e package.json (main/exports).
COPY --from=build --chown=gateway:gateway /repo/packages/contracts/package.json ./node_modules/@m3udeck/contracts/package.json
COPY --from=build --chown=gateway:gateway /repo/packages/contracts/dist ./node_modules/@m3udeck/contracts/dist
COPY --from=build --chown=gateway:gateway /repo/packages/core/package.json ./node_modules/@m3udeck/core/package.json
COPY --from=build --chown=gateway:gateway /repo/packages/core/dist ./node_modules/@m3udeck/core/dist
COPY --from=build --chown=gateway:gateway /repo/packages/gateway/package.json ./node_modules/@m3udeck/gateway/package.json
COPY --from=build --chown=gateway:gateway /repo/packages/gateway/dist ./node_modules/@m3udeck/gateway/dist

USER gateway
EXPOSE 8787
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8787/api/v1/health >/dev/null 2>&1 || exit 1

CMD ["node", "node_modules/@m3udeck/gateway/dist/headless.js"]