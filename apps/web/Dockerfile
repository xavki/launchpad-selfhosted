# Imagen de producción del panel. Contexto de build: la RAÍZ del repo (monorepo pnpm).
#
# Compila el panel (Vite) y lo sirve como ficheros estáticos con otro Caddy, solo dentro de la red de control: el
# Caddy principal le reenvía las peticiones (LP_PANEL_WEB, en infra/caddy/generate-templates.mjs). En desarrollo ese
# papel lo hace el servidor de Vite.
ARG NODE_VERSION=24
ARG CADDY_VERSION=2.11.9

# El Caddy de infra/caddy/Dockerfile, con sus mismas instrucciones para que Docker reutilice lo ya compilado.
FROM caddy:${CADDY_VERSION}-builder AS builder
ARG CADDY_VERSION
RUN XCADDY_SETCAP=0 xcaddy build v${CADDY_VERSION} --with github.com/caddy-dns/cloudflare@v0.2.4 \
    --replace github.com/smallstep/certificates=github.com/smallstep/certificates@v0.31.0

FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
# Los permisos, por si se clonó con un umask restrictivo (077): el usuario de la imagen final tiene que leerlos.
RUN pnpm --filter @launchpad/web build && chmod -R a+rX apps/web/dist apps/web/Caddyfile

FROM caddy:${CADDY_VERSION}-alpine AS runtime
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
# Parches de seguridad de Alpine. Y sin root: Docker permite abrir el puerto 80 sin privilegios en el contenedor.
RUN apk upgrade --no-cache && chown -R nobody:nobody /data /config
COPY --from=build /repo/apps/web/dist /srv
COPY --from=build /repo/apps/web/Caddyfile /etc/caddy/Caddyfile
USER nobody
EXPOSE 80
