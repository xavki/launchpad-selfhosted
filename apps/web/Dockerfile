# Imagen de producción del panel (Fase 8a). Contexto de build: la RAÍZ del repo (monorepo pnpm).
#
# No había ningún servidor de estáticos para el panel en producción: LP_PANEL_WEB (ver
# infra/caddy/generate-templates.mjs) es la dirección de un upstream HTTP al que el Caddy principal
# hace reverse_proxy, no una ruta de ficheros — en desarrollo ese upstream es Vite
# (host.docker.internal:5173). Esta imagen construye el panel (Vite) y lo sirve con Caddy (ya es una
# dependencia del proyecto) como fichero estático, con la caída a index.html propia de una SPA con
# rutas del lado del cliente (react-router).
ARG NODE_VERSION=24

FROM node:${NODE_VERSION}-alpine AS build
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @launchpad/web build

FROM caddy:2-alpine AS runtime
COPY --from=build /repo/apps/web/dist /srv
COPY apps/web/Caddyfile /etc/caddy/Caddyfile
EXPOSE 80
