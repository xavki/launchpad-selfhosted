# Imagen de producción de la API (Fase 8a). Contexto de build: la RAÍZ del repo (monorepo pnpm),
# no este directorio — "docker buildx build -f apps/api/Dockerfile ." desde la raíz.
#
# `tsdown` deja fuera del bundle las dependencias de terceros (solo empaqueta @launchpad/shared y
# @launchpad/db, que se publican como código TS fuente): en marcha hace falta node_modules con las
# dependencias de producción. `pnpm deploy --legacy` las resuelve y copia junto con `dist`, sin el resto
# del monorepo (el `--legacy` evita el modo de pnpm 10 que requiere "inject-workspace-packages").
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @launchpad/api build
RUN pnpm --filter @launchpad/api deploy --prod --legacy /out
# Migraciones en producción, con node y sin drizzle-kit (ver packages/db/tsdown.config.ts). Sus
# dependencias (drizzle-orm, postgres) ya están en node_modules: son dependencias directas de la
# API también. Se copian dist/ y drizzle/ juntos porque el script resuelve esta última con una ruta
# relativa (../drizzle) a su propia ubicación.
RUN pnpm --filter @launchpad/db build

FROM node:${NODE_VERSION}-alpine AS runtime
RUN addgroup -S launchpad && adduser -S launchpad -G launchpad
WORKDIR /app
COPY --from=build --chown=launchpad:launchpad /out/package.json ./package.json
COPY --from=build --chown=launchpad:launchpad /out/node_modules ./node_modules
COPY --from=build --chown=launchpad:launchpad /out/dist ./dist
COPY --from=build --chown=launchpad:launchpad /repo/packages/db/dist ./db/dist
COPY --from=build --chown=launchpad:launchpad /repo/packages/db/drizzle ./db/drizzle
USER launchpad
ENV NODE_ENV=production
EXPOSE 4000
CMD ["node", "dist/index.mjs"]
