#!/bin/sh
# Genera la configuración de Caddy a partir de la plantilla del modo TLS elegido y arranca Caddy.
#
#   LP_TLS_MODE      local | staging | production   (obligatorio, sin valor por defecto)
#   LP_BASE_DOMAIN   dominio base (p. ej. example.com o localhost)
#   LP_ADMIN_LISTEN  IP:puerto de la Admin API. Debe ser la IP de Caddy en la red de control,
#                    NUNCA 0.0.0.0: Caddy está conectado a las redes de las apps.
#   LP_PANEL_API / LP_PANEL_WEB   host:puerto de la API y del panel
#   LP_HTTPS_PORT    puerto HTTPS (staging/production). 443 por defecto; otro si el 443 ya lo usa
#                    otro servicio de la VM (Fase 8a). Sin redirección en el 80: ver generate-templates.mjs.
#   LP_ACME_EMAIL    correo para Let's Encrypt (staging/production)
#   CLOUDFLARE_API_TOKEN          (staging/production) se lee en tiempo de ejecución con el
#                    placeholder {env.CLOUDFLARE_API_TOKEN}: no se escribe en ningún fichero.
set -eu

fail() { echo "lp-caddy: $1" >&2; exit 64; }

case "${LP_TLS_MODE:-}" in
  local|staging|production) ;;
  *) fail "LP_TLS_MODE debe ser local, staging o production" ;;
esac

# Los valores se insertan con sed: se validan antes para que no puedan romper el JSON ni el sed.
valid_host() { printf '%s' "$1" | grep -Eq '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'; }
valid_hostport() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9.-]{1,253}:[0-9]{1,5}$'; }

valid_host "${LP_BASE_DOMAIN:-}" || fail "LP_BASE_DOMAIN inválido"
valid_hostport "${LP_ADMIN_LISTEN:-}" || fail "LP_ADMIN_LISTEN inválido (IP:puerto)"
case "$LP_ADMIN_LISTEN" in
  0.0.0.0:*|:*) fail "LP_ADMIN_LISTEN no puede escuchar en todas las interfaces" ;;
esac
valid_hostport "${LP_PANEL_API:-}" || fail "LP_PANEL_API inválido (host:puerto)"
valid_hostport "${LP_PANEL_WEB:-}" || fail "LP_PANEL_WEB inválido (host:puerto)"

LP_HTTPS_PORT="${LP_HTTPS_PORT:-443}"
case "$LP_HTTPS_PORT" in
  ''|*[!0-9]*) fail "LP_HTTPS_PORT debe ser un número de puerto" ;;
esac
[ "$LP_HTTPS_PORT" -ge 1 ] && [ "$LP_HTTPS_PORT" -le 65535 ] || fail "LP_HTTPS_PORT debe estar entre 1 y 65535"

if [ "$LP_TLS_MODE" != local ]; then
  printf '%s' "${LP_ACME_EMAIL:-}" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' \
    || fail "LP_ACME_EMAIL inválido"
  # Solo se comprueba que exista y tenga forma de token; su valor nunca se imprime.
  # Ojo: si el formato no le gusta, el módulo de Cloudflare INCLUYE EL TOKEN en su mensaje de error.
  # Por eso se valida aquí antes de arrancar Caddy (los tokens de Cloudflare son [A-Za-z0-9_-]).
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || fail "falta CLOUDFLARE_API_TOKEN"
  printf '%s' "$CLOUDFLARE_API_TOKEN" | grep -Eq '^[A-Za-z0-9_-]{35,80}$' \
    || fail "CLOUDFLARE_API_TOKEN no tiene formato de token de Cloudflare (no se muestra su valor)"
fi

out=/config/caddy/launchpad.json
sed \
  -e "s|__BASE_DOMAIN__|${LP_BASE_DOMAIN}|g" \
  -e "s|__ADMIN_LISTEN__|${LP_ADMIN_LISTEN}|g" \
  -e "s|__PANEL_API__|${LP_PANEL_API}|g" \
  -e "s|__PANEL_WEB__|${LP_PANEL_WEB}|g" \
  -e "s|__ACME_EMAIL__|${LP_ACME_EMAIL:-}|g" \
  -e "s|__HTTPS_LISTEN__|:${LP_HTTPS_PORT}|g" \
  "/etc/caddy/templates/${LP_TLS_MODE}.json" > "$out"

echo "lp-caddy: modo ${LP_TLS_MODE}, dominio ${LP_BASE_DOMAIN}, admin en ${LP_ADMIN_LISTEN}, https en :${LP_HTTPS_PORT}"
if [ "${1:-}" = validate ]; then exec caddy validate --config "$out"; fi
exec caddy run --config "$out"
