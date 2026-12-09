# Caddy de Launchpad: Caddy oficial + módulo DNS de Cloudflare (para el certificado comodín por DNS-01).
# Versiones fijadas: cambiar cualquiera de las dos es una decisión explícita, no un efecto del rebuild.
# Imágenes base oficiales multi-arch: se construye igual en amd64 y en arm64 (la VM de Oracle).
ARG CADDY_VERSION=2.11.9

FROM caddy:${CADDY_VERSION}-builder AS builder
ARG CADDY_VERSION
RUN xcaddy build v${CADDY_VERSION} --with github.com/caddy-dns/cloudflare@v0.2.4

FROM caddy:${CADDY_VERSION}-alpine
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY templates/ /etc/caddy/templates/
COPY entrypoint.sh /usr/local/bin/lp-caddy-entrypoint
# La imagen oficial marca el binario con la capacidad cap_net_bind_service (setcap). Con
# --cap-drop ALL y no-new-privileges, el kernel se NIEGA a ejecutar un binario con capacidades de
# fichero ("Operation not permitted"), así que se le quitan: no hacen falta (ver más abajo).
RUN setcap -r /usr/bin/caddy
# Usuario sin privilegios. Docker permite abrir puertos bajos (80/443) sin capacidades dentro del
# contenedor (net.ipv4.ip_unprivileged_port_start=0), así que root no hace falta.
# /data guarda certificados y claves ACME: debe ser un volumen persistente (ver docs/deploy.md).
RUN addgroup -S -g 10001 caddy && adduser -S -D -H -u 10001 -G caddy caddy \
    && mkdir -p /data/caddy /config/caddy \
    && chown -R caddy:caddy /data /config \
    && chmod 0755 /usr/local/bin/lp-caddy-entrypoint
USER caddy
ENTRYPOINT ["/usr/local/bin/lp-caddy-entrypoint"]
