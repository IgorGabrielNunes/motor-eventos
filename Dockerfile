# syntax=docker/dockerfile:1
FROM node:26.15.1-trixie-slim AS base
WORKDIR /app
ENV NPM_CONFIG_FUND=false NPM_CONFIG_UPDATE_NOTIFIER=false

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build

FROM base AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web ./
RUN npm run build

# Uso unico no deploy. Separado porque o CLI do Prisma nao deve existir na imagem que atende trafego.
FROM build AS migrate
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

FROM base AS deps
COPY package.json package-lock.json ./
# O @prisma/client declara CLI e TypeScript como peers opcionais e o npm os instala mesmo com --omit=dev.
RUN npm ci --omit=dev && cd node_modules && rm -rf prisma effect mysql2 typescript react react-dom @electric-sql \
    @prisma/config @prisma/dev @prisma/engines @prisma/engines-version @prisma/fetch-engine @prisma/get-platform \
    @prisma/query-plan-executor @prisma/streams-local @prisma/studio-core

# Imagem unica dos quatro processos; o entrypoint e escolhido no comando.
FROM base AS runtime
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps
# npm nao e usado em runtime e so amplia a superficie para o scan.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn*
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=web /app/dist/web ./dist/web
USER node
EXPOSE 3000 9464
CMD ["node", "dist/entrypoints/api.js"]
