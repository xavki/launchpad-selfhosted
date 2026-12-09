#!/bin/sh
# ¿Puede una app desplegada llegar a una base de datos de la MISMA máquina? (Fase 5)
#
# Se ejecuta DENTRO de un dockerd de Linux (dind), nunca en la VM ni en Docker Desktop (que no aplica
# el aislamiento entre redes; ver docs/security.md):
#
#   docker run -d --privileged --name lp-dind docker:dind
#   docker save busybox:1.37 | docker exec -i lp-dind docker load
#   docker exec -i lp-dind sh < infra/dev/same-vm-db-check.sh
#   docker rm -f lp-dind
#
# Simula tres bases de datos con un servidor HTTP mínimo (solo importa si hay conexión TCP):
#   A. Contenedor en OTRA red Docker (como el Postgres de otro servicio), por su IP.
#   B. El mismo contenedor por su puerto PUBLICADO en el host (-p 15432:5432).
#   C. Servicio en la red del HOST (como un Postgres instalado en la VM), puerto 25432.
#   D. Contenedor con el puerto publicado SOLO en 127.0.0.1 (-p 127.0.0.1:15433:5432).
# Y prueba desde una red de app (bridge lp-*), en tres pasos:
#   1. Sin reglas.
#   2. Con la regla de la Fase 8: iptables -I INPUT -i lp-+ -j DROP
#   3. Además, con la regla propuesta en la Fase 5 para los puertos publicados de otros contenedores:
#      iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP
# En cada paso comprueba también que la app sigue saliendo a Internet y que dentro de su propia red
# (lo que usa Caddy para llegar a ella) todo sigue funcionando.
set -u

docker network create other >/dev/null
docker network create --opt com.docker.network.bridge.name=lp-dbcheck \
  --subnet 10.202.9.0/24 lp-dbcheck >/dev/null

docker run -d --name db-other --network other -p 15432:5432 -p 127.0.0.1:15433:5432 busybox:1.37 \
  sh -c 'mkdir /w && echo respuesta-db-otra-red > /w/index.html && httpd -f -p 5432 -h /w' >/dev/null
docker run -d --name db-host --network host busybox:1.37 \
  sh -c 'mkdir /w && echo respuesta-db-host > /w/index.html && httpd -f -p 25432 -h /w' >/dev/null
# Otra "app" en la misma red lp-*: el camino de Caddy hacia la app.
docker run -d --name same-net --network lp-dbcheck busybox:1.37 \
  sh -c 'mkdir /w && echo respuesta-misma-red > /w/index.html && httpd -f -p 8080 -h /w' >/dev/null
sleep 2

DB_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "other").IPAddress}}' db-other)
GW=10.202.9.1
HOST_IP=$(ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1)
SAME_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "lp-dbcheck").IPAddress}}' same-net)

probe() {
  result=$(docker run --rm --network lp-dbcheck busybox:1.37 \
    sh -c "wget -T 3 -qO- http://$2:$3/ 2>/dev/null || echo BLOQUEADO")
  printf '  %-58s %s\n' "$1 ($2:$3)" "$result"
}

run_all() {
  probe 'A. contenedor de otra red, por su IP' "$DB_IP" 5432
  probe 'B. puerto publicado, por la pasarela de la red de la app' "$GW" 15432
  probe 'B. puerto publicado, por la IP del host' "$HOST_IP" 15432
  probe 'C. servicio del host, por la pasarela de la red de la app' "$GW" 25432
  probe 'C. servicio del host, por la IP del host' "$HOST_IP" 25432
  probe 'D. publicado solo en 127.0.0.1, por la pasarela' "$GW" 15433
  probe 'D. publicado solo en 127.0.0.1, por la IP del host' "$HOST_IP" 15433
  probe 'Control: misma red lp-* (camino de Caddy)' "$SAME_IP" 8080
  internet=$(docker run --rm --network lp-dbcheck busybox:1.37 \
    sh -c 'wget -T 5 -qO- http://1.1.1.1/ >/dev/null 2>&1 && echo OK || echo SIN-SALIDA')
  printf '  %-58s %s\n' 'Control: salida a Internet (http://1.1.1.1, sin DNS)' "$internet"
}

echo "Docker $(docker version --format '{{.Server.Version}}'), iptables $(iptables --version)"
echo 'Sin la regla de la Fase 8:'
run_all
iptables -I INPUT -i lp-+ -j DROP
echo 'Con iptables -I INPUT -i lp-+ -j DROP:'
run_all
iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP
echo 'Además con iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP:'
run_all

docker rm -f db-other db-host same-net >/dev/null
docker network rm lp-dbcheck other >/dev/null
