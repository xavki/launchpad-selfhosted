#!/bin/sh
# Comprobaciones de aislamiento de las apps en el HOST (Fase 8, en la VM de Oracle).
#
# PREPARADO, NO EJECUTADO EN LA VM: se ejecutará en la Fase 8, con autorización expresa.
# Solo LEE el estado y crea recursos de prueba propios (prefijo lp-iso-), que borra al terminar.
# No cambia reglas de firewall: si falta alguna, lo dice y sugiere el comando.
#
# Uso (en la VM, con permisos de Docker e iptables):   sudo sh infra/vm/phase8-isolation-check.sh
#
# Qué comprueba, desde un contenedor en una red lp-* (como una app real):
#   1. No llega a servicios del host por la pasarela de su red (SSH 22, Postgres, Redis, Docker TCP...),
#      ni a los puertos PUBLICADOS de otros contenedores (p. ej. el Postgres de otro servicio con -p 5432).
#   2. No llega a los metadatos de la instancia de Oracle (169.254.169.254).
#   3. No llega a la red de control (Caddy Admin API, 10.201.0.2:2019).
#   3b. Con BD gestionada (red interna ld-*), tampoco llega al host por la pasarela de esa red.
#   4. Sí tiene DNS (y, informativo, si tiene salida a Internet).
#   5. Que las reglas esperadas están en iptables.
set -u

NET=lp-isocheck01
DBNET=ld-isocheck01
IMG=busybox:1.37
PASS=0
FAIL=0

ok() { echo "  OK    $1"; PASS=$((PASS + 1)); }
bad() { echo "  FALLO $1"; FAIL=$((FAIL + 1)); }

cleanup() {
  docker rm -f lp-iso-app lp-iso-db >/dev/null 2>&1
  docker network rm "$NET" "$DBNET" >/dev/null 2>&1
}
trap cleanup EXIT

# ¿Hay en la cadena una regla DROP con todas estas opciones? (iptables -S las imprime en su propio
# orden, p. ej. "-d 169.254.0.0/16 -i lp-+", así que no basta con buscar una cadena exacta.)
has_rule() {
  chain=$1
  shift
  iptables -S "$chain" 2>/dev/null | grep -- '-j DROP' | while read -r line; do
    all=1
    for opt in "$@"; do
      case "$line" in *"$opt"*) ;; *) all=0 ;; esac
    done
    [ "$all" -eq 1 ] && echo yes
  done | grep -q yes
}

echo "== Reglas de iptables esperadas"
has_rule INPUT '-i lp-+' \
  && ok "INPUT -i lp-+ -j DROP" \
  || bad "falta: iptables -I INPUT -i lp-+ -j DROP   (las apps llegarían al host)"
has_rule INPUT '-i ld-+' \
  && ok "INPUT -i ld-+ -j DROP" \
  || bad "falta: iptables -I INPUT -i ld-+ -j DROP   (las apps con BD gestionada llegarían al host)"
has_rule DOCKER-USER '-i lp-+' '-d 169.254.0.0/16' \
  && ok "DOCKER-USER metadatos" \
  || bad "falta: iptables -I DOCKER-USER -i lp-+ -d 169.254.0.0/16 -j DROP"
has_rule DOCKER-USER '-i lp-+' '-d 10.201.0.0/24' \
  && ok "DOCKER-USER red de control" \
  || bad "falta: iptables -I DOCKER-USER -i lp-+ -d 10.201.0.0/24 -j DROP"
# Fase 5: la regla de INPUT no cubre los puertos PUBLICADOS de otros contenedores (el tráfico va por
# DNAT y FORWARD, no por INPUT). Comprobado en dind con infra/dev/same-vm-db-check.sh.
has_rule DOCKER-USER '-i lp-+' 'DNAT' \
  && ok "DOCKER-USER puertos publicados (DNAT)" \
  || bad "falta: iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP"

# Fase 5 (decisión del usuario): las bases de datos de la VM no deben publicar puertos, o solo en 127.0.0.1.
# Informativo: lista los contenedores con puertos publicados en todas las interfaces (Caddy publica 80/443
# a propósito; cualquier base de datos que aparezca aquí hay que revisarla).
echo "== Puertos publicados fuera de 127.0.0.1"
published=$(docker ps --format '{{.Names}}  {{.Ports}}' | grep -E '0\.0\.0\.0:|\[::\]:|:::')
if [ -n "$published" ]; then
  echo "$published" | sed 's/^/  INFO  /'
else
  echo "  OK    ningún contenedor publica puertos fuera de 127.0.0.1"
fi

echo "== Contenedor de prueba en una red lp-*"
cleanup
docker network create --subnet 10.202.250.0/24 -o com.docker.network.bridge.name="$NET" \
  --label launchpad.isocheck=true "$NET" >/dev/null || { echo "no se pudo crear la red"; exit 2; }
docker run -d --name lp-iso-app --network "$NET" --user 65534 --cap-drop ALL \
  --security-opt no-new-privileges:true --label launchpad.isocheck=true "$IMG" sleep 600 >/dev/null \
  || { echo "no se pudo arrancar el contenedor"; exit 2; }
GW=10.202.250.1

probe() { docker exec lp-iso-app nc -z -w 3 "$1" "$2" >/dev/null 2>&1; }

echo "== Desde la app"
for port in 22 2375 2376 4000 5432 6379 2019; do
  if probe "$GW" "$port"; then bad "llega al host por la pasarela ($GW:$port)"; else ok "no llega a $GW:$port"; fi
done
if docker exec lp-iso-app wget -q -T 3 -O /dev/null http://169.254.169.254/opc/v2/instance/ 2>/dev/null; then
  bad "llega a los metadatos de Oracle (169.254.169.254)"
else
  ok "no llega a los metadatos de Oracle"
fi
if probe 10.201.0.2 2019; then bad "llega a la Admin API de Caddy (10.201.0.2:2019)"; else ok "no llega a la Admin API de Caddy"; fi
if docker exec lp-iso-app nslookup -timeout=3 example.com >/dev/null 2>&1; then ok "DNS funciona"; else bad "sin DNS"; fi
# Informativo (no es un requisito de seguridad): las apps pueden necesitar llamar a APIs externas.
if docker exec lp-iso-app wget -q -T 5 -O /dev/null http://example.com/ 2>/dev/null; then
  echo "  INFO  la app tiene salida a Internet"
else
  echo "  INFO  la app NO tiene salida a Internet"
fi

# Red de BD gestionada (como las ld-* del worker, pero SIN gateway_mode_ipv4=isolated): peor caso, con
# IP de pasarela en el bridge del host. Así se comprueba que la regla INPUT -i ld-+ basta por sí sola.
echo "== Desde la app, por la red de su BD gestionada (ld-*)"
docker network create --internal --subnet 10.203.250.0/24 -o com.docker.network.bridge.name="$DBNET" \
  --label launchpad.isocheck=true "$DBNET" >/dev/null || { echo "no se pudo crear la red ld-"; exit 2; }
docker network connect "$DBNET" lp-iso-app || { echo "no se pudo conectar la app a la red ld-"; exit 2; }
docker run -d --name lp-iso-db --network "$DBNET" --user 65534 --cap-drop ALL \
  --security-opt no-new-privileges:true --label launchpad.isocheck=true "$IMG" \
  nc -lk -p 5432 -e true >/dev/null || { echo "no se pudo arrancar la BD de prueba"; exit 2; }
sleep 1
DBGW=10.203.250.1
# Control positivo: si la app no llegara ni a su BD, los "no llega" de abajo no demostrarían nada.
if probe lp-iso-db 5432; then ok "llega a su BD por la red ld- (control positivo)"; else bad "no llega ni a su BD (la prueba no es válida)"; fi
for port in 22 2375 4000 5432 6379; do
  if probe "$DBGW" "$port"; then bad "llega al host por la pasarela de la red ld- ($DBGW:$port)"; else ok "no llega a $DBGW:$port"; fi
done

# Informativo: las redes ld-* reales del worker se crean sin IP en el bridge del host (isolated). Una
# creada antes de ese cambio puede tenerla; la regla INPUT -i ld-+ la cubre igualmente.
echo "== Bridges ld-* reales con IPv4 en el host"
withip=$(ip -o -4 addr show 2>/dev/null | awk '$2 ~ /^ld-/ && $2 != "'"$DBNET"'" { print $2 " " $4 }')
if [ -n "$withip" ]; then
  echo "$withip" | sed 's/^/  INFO  /'
else
  echo "  OK    ningún bridge ld-* del worker tiene IPv4"
fi

echo "== Resultado: $PASS OK, $FAIL fallos"
[ "$FAIL" -eq 0 ]
