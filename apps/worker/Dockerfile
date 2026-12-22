# Imagen de producción del worker. Contexto de build: la RAÍZ del repo (monorepo pnpm),
# no este directorio — "docker buildx build -f apps/worker/Dockerfile ." desde la raíz.
#
# Necesita, además de node_modules (ver nota en apps/api/Dockerfile): git ≥2.31 (GIT_CONFIG_COUNT,
# ver src/git.ts) y el CLI de docker con el plugin buildx (BuildKit; dockerode ya no basta para
# construir imágenes — ver docs/architecture.md). NO corre como usuario sin privilegios: en
# producción se le monta el socket de Docker del host, que ya equivale a control total del host
# (puede crear un contenedor privilegiado), así que forzar un UID distinto de root en el contenedor
# no añade aislamiento real, solo fricción con los permisos del socket.
ARG NODE_VERSION=24

# docker-buildx se compila aquí porque ni Docker ni Alpine han publicado aún uno con la biblioteca estándar de Go y estas
# dos dependencias corregidas. Cuando Alpine traiga una versión posterior a esta, quitar la etapa y volver a instalar
# `docker-cli-buildx`. El `go clean` evita guardar 2 GB en la caché de builds del servidor.
FROM golang:1.27-alpine AS buildx
ARG BUILDX_VERSION=0.39.1
WORKDIR /src
RUN go mod init launchpad/buildx \
  && go get github.com/docker/buildx/cmd/buildx@v${BUILDX_VERSION} \
    golang.org/x/net@v0.64.0 github.com/moby/go-archive@v0.3.0 \
  && CGO_ENABLED=0 go build -trimpath -o /docker-buildx \
    -ldflags "-s -w -X github.com/docker/buildx/version.Version=v${BUILDX_VERSION}" github.com/docker/buildx/cmd/buildx \
  && go clean -cache -modcache

FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @launchpad/worker build
RUN pnpm --filter @launchpad/worker deploy --prod --legacy /out

FROM node:${NODE_VERSION}-alpine AS runtime
# Fuera npm, corepack y yarn: el worker solo ejecuta `node` (ver apps/api/Dockerfile).
RUN apk upgrade --no-cache \
  && apk add --no-cache git docker-cli \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=buildx /docker-buildx /usr/libexec/docker/cli-plugins/docker-buildx
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
ENV NODE_ENV=production
CMD ["node", "dist/index.mjs"]
