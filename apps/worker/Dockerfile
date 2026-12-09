# Imagen de producción del worker (Fase 8a). Contexto de build: la RAÍZ del repo (monorepo pnpm),
# no este directorio — "docker buildx build -f apps/worker/Dockerfile ." desde la raíz.
#
# Necesita, además de node_modules (ver nota en apps/api/Dockerfile): git ≥2.31 (GIT_CONFIG_COUNT,
# ver src/git.ts) y el CLI de docker con el plugin buildx (BuildKit; dockerode ya no basta para
# construir imágenes — ver docs/architecture.md). NO corre como usuario sin privilegios: en
# producción se le monta el socket de Docker del host, que ya equivale a control total del host
# (puede crear un contenedor privilegiado), así que forzar un UID distinto de root en el contenedor
# no añade aislamiento real, solo friction con los permisos del socket.
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @launchpad/worker build
RUN pnpm --filter @launchpad/worker deploy --prod --legacy /out

FROM node:${NODE_VERSION}-alpine AS runtime
RUN apk add --no-cache git docker-cli docker-cli-buildx
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
ENV NODE_ENV=production
CMD ["node", "dist/index.mjs"]
