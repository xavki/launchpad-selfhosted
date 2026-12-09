#!/bin/sh
# Reglas de iptables de Launchpad para el servidor (host). Idempotente: comprueba cada regla con -C antes
# de insertarla y solo quita las suyas.
#
#   sudo sh infra/host/launchpad-iptables.sh [add|remove|status]
#
# Variables (opcionales):
#   LP_PORT=443         puerto HTTPS que publica Caddy (el LP_HTTPS_PORT del .env)
#   LP_BLOCK_DNAT=0     1 = añade también la regla DNAT (ver más abajo). Desactivada por defecto.
#
# Alcance: todas las reglas de aislamiento afectan SOLO a tráfico que entra por las interfaces lp-* (redes
# de las apps) y ld-* (redes de las BD gestionadas), que crea el worker. Las redes de Launchpad (lp-control,
# lp-data) y las de otros servicios usan interfaces br-<id> y no se ven afectadas. La única regla que toca
# otro tráfico es la del puerto HTTPS, y solo si hace falta (ver port_rule).
#
# Vuelta atrás: `remove` quita SOLO estas reglas (iptables -D). Nunca uses iptables-restore en caliente
# con una copia antigua: sustituiría también las reglas que crean Docker y otros servicios.
set -eu

LP_PORT="${LP_PORT:-443}"
LP_BLOCK_DNAT="${LP_BLOCK_DNAT:-0}"
case "$LP_PORT" in '' | *[!0-9]*) echo "launchpad-iptables: LP_PORT inválido" >&2; exit 64 ;; esac

# Las apps no llegan a servicios del host (SSH, Docker...), ni por la red de su BD gestionada, ni a los
# metadatos de la nube, ni a la red de control (Admin API de Caddy).
ISOLATION_RULES='INPUT -i lp-+ -j DROP
INPUT -i ld-+ -j DROP
DOCKER-USER -i lp-+ -d 169.254.0.0/16 -j DROP
DOCKER-USER -i lp-+ -d 10.201.0.0/24 -j DROP'
# Las apps no llegan a puertos PUBLICADOS de otros contenedores del host. Opcional: también corta las
# llamadas de una app a otra app (o a otro servicio del servidor) por su dominio público (hairpin).
DNAT_RULE='DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP'

PORT_RULE="INPUT -p tcp -m tcp --dport $LP_PORT -m comment --comment launchpad -j ACCEPT"

isolation_rules() {
  echo "$ISOLATION_RULES"
  if [ "$LP_BLOCK_DNAT" = 1 ]; then echo "$DNAT_RULE"; fi
}

# Posición del primer REJECT/DROP de INPUT que NO sea una de nuestras reglas -i lp-+/ld-+ (vacío si no hay).
first_reject() {
  iptables -S INPUT | awk 'NR > 1 { n++ } NR > 1 && / -j (REJECT|DROP)/ && !/-i l[pd]-\+/ { print n; exit }'
}

# Puerto HTTPS. Docker reenvía los puertos publicados por FORWARD, no por INPUT, así que en la mayoría de
# servidores esta regla no hace falta. Solo se añade si INPUT acaba rechazando (REJECT/DROP o política DROP,
# como en algunas imágenes de proveedores cloud): entonces va justo antes del primer rechazo.
port_rule() {
  set -- $PORT_RULE
  shift
  if iptables -C INPUT "$@" 2>/dev/null; then return; fi
  pos=$(first_reject)
  policy=$(iptables -S INPUT | awk 'NR == 1 { print $3 }')
  if [ -n "$pos" ]; then
    iptables -I INPUT "$pos" "$@"
  elif [ "$policy" = DROP ]; then
    iptables -A INPUT "$@"
  else
    echo "launchpad-iptables: INPUT no rechaza nada (política $policy): no hace falta abrir el $LP_PORT"
  fi
}

add() {
  iptables -L DOCKER-USER -n >/dev/null 2>&1 || { echo "launchpad-iptables: falta la cadena DOCKER-USER (¿arrancó Docker?)" >&2; exit 1; }
  isolation_rules | while read -r chain rule; do
    # shellcheck disable=SC2086
    iptables -C "$chain" $rule 2>/dev/null || iptables -I "$chain" 1 $rule
  done
  port_rule
}

remove() {
  { echo "$ISOLATION_RULES"; echo "$DNAT_RULE"; echo "$PORT_RULE"; } | while read -r chain rule; do
    # shellcheck disable=SC2086
    while iptables -C "$chain" $rule 2>/dev/null; do iptables -D "$chain" $rule; done
  done
}

status() {
  iptables -S INPUT | grep -E -- '-i l[pd]-\+|--comment launchpad' || true
  iptables -S DOCKER-USER | grep -E -- '-i lp-\+' || true
}

case "${1:-add}" in
  add) add ;;
  remove) remove ;;
  status) status ;;
  *) echo "uso: $0 [add|remove|status]" >&2; exit 64 ;;
esac
