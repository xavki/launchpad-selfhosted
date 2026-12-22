# Caddy de Launchpad: Caddy oficial + módulo DNS de Cloudflare (para el certificado comodín por DNS-01).
# Versiones fijadas: cambiar cualquiera de las dos es una decisión explícita, no un efecto del rebuild.
# Imágenes base oficiales multi-arch: se construye igual en amd64 y en arm64.
ARG CADDY_VERSION=2.11.9

FROM caddy:${CADDY_VERSION}-builder AS builder
ARG CADDY_VERSION
# Sin XCADDY_SETCAP=0, la imagen builder marca el binario con la capacidad cap_net_bind_service. Con
# --cap-drop ALL y no-new-privileges, el kernel se NIEGA a ejecutar un binario con capacidades de
# fichero ("Operation not permitted"). No hacen falta (ver más abajo).
#
# El --replace saca go-jose v3, que tiene avisos de seguridad y ninguna versión publicada que los corrija. La arrastra
# smallstep/certificates 0.30, una dependencia de Caddy. La 0.31 ya no la usa, y pide además las versiones corregidas de
# golang.org/x/net y klauspost/compress. Quitarlo solo cuando el go.mod de la versión de Caddy pida la 0.31 o posterior:
# hoy, solo la rama de desarrollo.
RUN XCADDY_SETCAP=0 xcaddy build v${CADDY_VERSION} --with github.com/caddy-dns/cloudflare@v0.2.4 \
    --replace github.com/smallstep/certificates=github.com/smallstep/certificates@v0.31.0

FROM caddy:${CADDY_VERSION}-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY templates/ /etc/caddy/templates/
COPY entrypoint.sh /usr/local/bin/lp-caddy-entrypoint
RUN apk upgrade --no-cache
# Usuario sin privilegios. Docker permite abrir puertos bajos (80/443) sin capacidades dentro del
# contenedor (net.ipv4.ip_unprivileged_port_start=0), así que root no hace falta.
# /data guarda certificados y claves ACME: debe ser un volumen persistente.
# Los permisos: los ficheros del repo llegan con los que tengan en el servidor y, si se clonó con un umask
# restrictivo (077), este usuario no podría leerlos.
RUN addgroup -S -g 10001 caddy && adduser -S -D -H -u 10001 -G caddy caddy \
    && mkdir -p /data/caddy /config/caddy \
    && chown -R caddy:caddy /data /config \
    && chmod -R a+rX /etc/caddy \
    && chmod 0755 /usr/local/bin/lp-caddy-entrypoint
USER caddy
ENTRYPOINT ["/usr/local/bin/lp-caddy-entrypoint"]
