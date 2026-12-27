#!/bin/sh
# Comprueba, desde dentro de un contenedor como el de una app, que las reglas de launchpad-iptables.sh aíslan de
# verdad el servidor. Solo LEE el estado y crea recursos de prueba propios (prefijo lp-iso-), que borra al
# terminar. No cambia ninguna regla: si falta alguna, lo dice.
#
#   sudo sh infra/host/isolation-check.sh
#
# Qué comprueba:
#   1. Que están las reglas.
#   2. Que una app (red lp-*) no llega a servicios del servidor por la pasarela de su red, ni a los metadatos de la
#      nube (169.254.169.254), ni a la red de control (Admin API de Caddy), y sí tiene DNS.
#   3. Que tampoco llega al servidor por la red de su base de datos (ld-*).
#   4. Que un build (red por defecto de Docker) no llega a los metadatos de la nube.
# Termina con error si algo falla. Las líneas INFO son avisos: conviene leerlas, pero no son fallos.
set -u

NET=lp-isocheck01
DBNET=ld-isocheck01
IMG=busybox:1.37
PASS=0
FAIL=0

ok() { echo "  OK    $1"; PASS=$((PASS + 1)); }
bad() { echo "  FAIL  $1"; FAIL=$((FAIL + 1)); }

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

echo "== Firewall rules (sudo sh infra/host/launchpad-iptables.sh)"
expect_rule() {
  name=$1
  shift
  if has_rule "$@"; then ok "$name"; else bad "missing: $name"; fi
}
expect_rule "apps cannot reach the server" INPUT '-i lp-+'
expect_rule "nor through their database network" INPUT '-i ld-+'
expect_rule "nor the cloud metadata" DOCKER-USER '-i lp-+' '-d 169.254.0.0/16'
expect_rule "nor the control network" DOCKER-USER '-i lp-+' '-d 10.201.0.0/24'
expect_rule "builds cannot reach the metadata" DOCKER-USER '-i docker0' '-d 169.254.169.254'
# La de INPUT no cubre los puertos PUBLICADOS de otros contenedores: ese tráfico va por DNAT y FORWARD. Es opcional
# porque también corta las llamadas de una app a otra por su dominio público.
if has_rule DOCKER-USER '-i lp-+' 'DNAT'; then
  ok "apps cannot reach other containers published ports (optional)"
else
  echo "  INFO  apps can reach other containers published ports (to block it: LP_BLOCK_DNAT=1)"
fi

# Caddy publica el 443 a propósito. Cualquier base de datos que salga aquí hay que revisarla.
echo "== Ports published outside 127.0.0.1"
published=$(docker ps --format '{{.Names}}  {{.Ports}}' | grep -E '0\.0\.0\.0:|\[::\]:|:::')
if [ -n "$published" ]; then
  echo "$published" | sed 's/^/  INFO  /'
else
  echo "  OK    no container publishes ports outside 127.0.0.1"
fi

echo "== Test container on an lp-* network"
cleanup
docker network create --subnet 10.202.250.0/24 -o com.docker.network.bridge.name="$NET" \
  --label launchpad.isocheck=true "$NET" >/dev/null || { echo "could not create the network"; exit 2; }
docker run -d --name lp-iso-app --network "$NET" --user 65534 --cap-drop ALL \
  --security-opt no-new-privileges:true --label launchpad.isocheck=true "$IMG" sleep 600 >/dev/null \
  || { echo "could not start the container"; exit 2; }
GW=10.202.250.1

probe() { docker exec lp-iso-app nc -z -w 3 "$1" "$2" >/dev/null 2>&1; }

echo "== From the app"
for port in 22 2375 2376 4000 5432 6379 2019; do
  if probe "$GW" "$port"; then bad "reaches the host through the gateway ($GW:$port)"; else ok "cannot reach $GW:$port"; fi
done
if probe 169.254.169.254 80; then
  bad "reaches the cloud metadata (169.254.169.254)"
else
  ok "cannot reach the cloud metadata"
fi
if probe 10.201.0.2 2019; then bad "reaches the Caddy Admin API (10.201.0.2:2019)"; else ok "cannot reach the Caddy Admin API"; fi
if docker exec lp-iso-app nslookup -timeout=3 example.com >/dev/null 2>&1; then ok "DNS works"; else bad "no DNS"; fi
# Informativo (no es un requisito de seguridad): las apps pueden necesitar llamar a APIs externas.
if docker exec lp-iso-app wget -q -T 5 -O /dev/null http://example.com/ 2>/dev/null; then
  echo "  INFO  the app has Internet access"
else
  echo "  INFO  the app has NO Internet access"
fi

# Red de BD gestionada (como las ld-* del worker, pero SIN gateway_mode_ipv4=isolated): peor caso, con
# IP de pasarela en el bridge del host. Así se comprueba que la regla INPUT -i ld-+ basta por sí sola.
echo "== From the app, through its managed database network (ld-*)"
docker network create --internal --subnet 10.203.250.0/24 -o com.docker.network.bridge.name="$DBNET" \
  --label launchpad.isocheck=true "$DBNET" >/dev/null || { echo "could not create the ld- network"; exit 2; }
docker network connect "$DBNET" lp-iso-app || { echo "could not connect the app to the ld- network"; exit 2; }
docker run -d --name lp-iso-db --network "$DBNET" --user 65534 --cap-drop ALL \
  --security-opt no-new-privileges:true --label launchpad.isocheck=true "$IMG" \
  nc -lk -p 5432 -e true >/dev/null || { echo "could not start the test database"; exit 2; }
sleep 1
DBGW=10.203.250.1
# Control positivo: si la app no llegara ni a su BD, los "no llega" de abajo no demostrarían nada.
if probe lp-iso-db 5432; then ok "reaches its database through the ld- network (positive control)"; else bad "cannot even reach its database (the test is not valid)"; fi
for port in 22 2375 4000 5432 6379; do
  if probe "$DBGW" "$port"; then bad "reaches the host through the ld- gateway ($DBGW:$port)"; else ok "cannot reach $DBGW:$port"; fi
done

# Informativo: las redes ld-* reales del worker se crean sin IP en el bridge del host (isolated). Una
# creada antes de ese cambio puede tenerla; la regla INPUT -i ld-+ la cubre igualmente.
echo "== Real ld-* bridges with IPv4 on the host"
withip=$(ip -o -4 addr show 2>/dev/null | awk '$2 ~ /^ld-/ && $2 != "'"$DBNET"'" { print $2 " " $4 }')
if [ -n "$withip" ]; then
  echo "$withip" | sed 's/^/  INFO  /'
else
  echo "  OK    no worker ld-* bridge has IPv4"
fi

echo "== From a build (Docker default network)"
if docker run --rm --label launchpad.isocheck=true "$IMG" nc -z -w 3 169.254.169.254 80 >/dev/null 2>&1; then
  bad "reaches the cloud metadata (169.254.169.254)"
else
  ok "cannot reach the cloud metadata"
fi

echo "== Result: $PASS OK, $FAIL failed"
[ "$FAIL" -eq 0 ]
