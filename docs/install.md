# Instalar Launchpad

Al terminar tendrás el panel en `https://launchpad.example.com`, una app publicada en `https://prueba.example.com` y,
si quieres, un despliegue con cada `git push`.

¿Solo quieres verlo funcionar? Salta a la [prueba local sin dominio](#prueba-local-sin-dominio).

> **Para quién es.** Para una sola persona que despliega **sus propios repositorios**. Launchpad ejecuta el código de esos
> repos en tu servidor con el aislamiento de Docker, que no es el de una máquina virtual. No despliegues código de
> terceros ni des acceso a otras personas. Más en [Seguridad](security.md) y en las
> [limitaciones conocidas](../README.md#limitaciones-conocidas).

En los ejemplos, `example.com` es tu dominio y `10.0.0.10` la IP pública de tu servidor. El panel y las guías están solo
en español.

## 1. Requisitos

| Qué              | Detalle                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Servidor         | Linux `x86_64` o `arm64`, con acceso por SSH. Docker Desktop (Windows, macOS) no sirve para producción.                                                                       |
| Memoria y disco  | Orientativo, no medido: 2 GB de RAM (mejor 4 GB) y 20 GB de disco libres. Debajo de esta tabla está de dónde sale.                                                            |
| Docker           | Docker Engine **28 o posterior**, con Compose **2.33.1 o posterior** y Buildx. [Cómo instalarlo](https://docs.docker.com/engine/install/).                                    |
| Usuario          | Con `sudo` y en el grupo `docker` ([cómo](https://docs.docker.com/engine/install/linux-postinstall/)).                                                                        |
| Dominio          | Con su zona DNS en **Cloudflare** (vale el plan gratuito). Es el único proveedor incluido: el certificado de todos los subdominios se pide a través del DNS.                  |
| Puertos          | En el firewall de tu proveedor, abiertos el **443 (TCP)** y tu SSH. El 80 no se usa. Launchpad no publica nada más: no abras el 2019, el 4000, el 5432 ni el 6379.            |
| Redes libres     | `10.201.0.0/24` (Launchpad), `10.202.0.0/16` (apps), `10.203.0.0/16` (bases de datos) y `10.204.0.0/16` (rutas externas). No pueden solaparse con otras redes del servidor.   |
| Una por servidor | Los nombres de contenedores, redes y volúmenes son fijos: no caben dos Launchpad en la misma máquina. Sí puede convivir con otros servicios, si le dejan libre el puerto 443. |

**Memoria y disco.** Launchpad en reposo usa unos 250 MB de RAM. Cada app puede usar hasta 512 MB (se cambia), igual que
cada base de datos. Los builds son lo que más pide y no tienen tope. En disco, sus imágenes ocupan 1,2 GB y su caché de
build unos 5 GB; suma las imágenes de tus apps y las copias de sus bases de datos.

Compruébalo en el servidor:

```bash
docker version --format '{{.Server.Version}}'    # 28 o más
docker compose version --short                   # 2.33.1 o más
docker buildx version                            # responde con una versión
sudo ss -ltnH 'sport = :443'                     # no imprime nada: el puerto está libre
command -v git curl openssl                      # tres rutas; si falta alguno, instálalo
```

Y que ninguna red existente choque con las de la tabla:

```bash
docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
ip -4 route
```

¿Puerto o redes ocupados? Se pueden cambiar: mira [Configuración](configuration.md).

## 2. DNS y token de Cloudflare

**Registros.** En la zona de tu dominio, crea dos registros con el proxy desactivado (_DNS only_, nube gris):

| Tipo | Nombre      | Contenido   | Proxy    |
| ---- | ----------- | ----------- | -------- |
| A    | `launchpad` | `10.0.0.10` | DNS only |
| A    | `*`         | `10.0.0.10` | DNS only |

- Los registros que ya tengas (`www`, `blog`…) mandan sobre el comodín y no cambian.
- No crees registros `AAAA`: Launchpad solo escucha en IPv4.
- Con el proxy activado (nube naranja), los visitantes reciben el certificado de Cloudflare y no el de tu servidor. No
  está probado.

Comprobación:

```bash
nslookup launchpad.example.com 1.1.1.1
nslookup loquesea.example.com 1.1.1.1
```

Deberías ver la IP de tu servidor en las dos respuestas.

**Token.** En Cloudflare, abre [API Tokens](https://dash.cloudflare.com/profile/api-tokens) → _Create Token_ → plantilla
_Edit zone DNS_, y en _Zone Resources_ elige **solo tu zona**. Cópialo ahora: no se vuelve a mostrar.

> **Cuidado con la caducidad.** El mismo token se usa cada vez que se renueva el certificado. Si caduca, el panel y todas
> las apps acabarán sin HTTPS, y nada avisa antes. No le pongas fecha, o apúntate un recordatorio para cambiarlo.

## 3. Descargar y configurar

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
install -m 600 .env.production.example .env
```

Git avisa de «detached HEAD»: es normal al descargar una versión concreta.

`lp` es un atajo que usan todas estas guías. Solo dura lo que dure la sesión: si abres otra terminal, repite el
`cd /opt/launchpad` y el `alias`.

Genera dos secretos. Cada orden imprime uno:

```bash
openssl rand -hex 24       # para POSTGRES_PASSWORD
openssl rand -base64 32    # para MASTER_KEY
```

> **Guarda la `MASTER_KEY` fuera del servidor**, en tu gestor de contraseñas. Cifra las variables de tus apps, los tokens
> de GitHub, los secretos de los webhooks y las contraseñas de las bases de datos. Sin ella no se recupera nada de eso,
> ni siquiera con una copia de seguridad.

Rellena los seis valores con `nano .env`:

| Variable               | Qué poner                                                                     |
| ---------------------- | ----------------------------------------------------------------------------- |
| `LP_BASE_DOMAIN`       | Tu dominio, sin `https://` ni `www`.                                          |
| `LP_TLS_MODE`          | Déjalo en `staging`: primero un certificado de pruebas.                       |
| `LP_ACME_EMAIL`        | Tu correo, para la cuenta de Let's Encrypt.                                   |
| `CLOUDFLARE_API_TOKEN` | El token del paso 2.                                                          |
| `POSTGRES_PASSWORD`    | El primer secreto. Solo letras y números: la contraseña va dentro de una URL. |
| `MASTER_KEY`           | El segundo secreto, completo (acaba en `=`).                                  |

Comprueba el fichero sin mostrar sus valores:

```bash
ls -l .env                                     # -rw------- : solo lo lee tu usuario
grep -cE '^[A-Z_]+=.*(<|example\.com)' .env    # 0 : no queda ningún hueco
```

No enseñes el `.env` en pantalla ni lo pegues en ningún sitio. Ojo: `docker compose config` también imprime sus valores.

Todo lo demás es opcional y está en [Configuración](configuration.md).

## 4. Construir y arrancar

**Construye las imágenes.** La primera vez tarda varios minutos:

```bash
lp build
```

Si el servidor tiene poca memoria, constrúyelas de una en una:
`for s in caddy api worker web; do lp build "$s"; done`.

Comprobación: `docker image ls --filter reference='launchpad-*'` enseña `launchpad-caddy`, `launchpad-api`,
`launchpad-worker` y `launchpad-web`, con la etiqueta `prod`.

**Prepara la base de datos:**

```bash
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
```

Deberías ver `Migraciones aplicadas`.

**Crea tu usuario.** Pregunta un nombre y una contraseña de 12 caracteres o más, que no se ve al escribirla:

```bash
lp run --rm api node dist/scripts/create-admin.mjs
```

Deberías ver `Administrador "…" creado.`

<details>
<summary>Si no te deja escribir la contraseña (sin terminal interactiva)</summary>

Pásala por una variable, sin que quede en el historial:

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD    # escríbela y pulsa Intro
lp run --rm -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD api node dist/scripts/create-admin.mjs
unset ADMIN_PASSWORD
```

</details>

**Arranca todo:**

```bash
lp up -d --wait
lp ps
```

Deberías ver seis contenedores en marcha: `postgres`, `redis`, `caddy`, `web`, `api` y `worker`. Todos salen como
`healthy` menos el `worker`, que no tiene comprobación propia.

## 5. Comprobar el certificado de pruebas

Let's Encrypt limita los certificados reales (cinco iguales por semana). Por eso se empieza con uno de pruebas: si algo
falla, no gastas ninguno.

Mira cómo lo pide Caddy, el servidor web de Launchpad (`Ctrl+C` para salir):

```bash
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
```

Espera hasta ver `certificate obtained successfully`. Puede tardar varios minutos, lo que tarda Cloudflare en publicar el
registro de comprobación. Si no llega, mira [El certificado no se emite](troubleshooting.md#el-certificado-no-se-emite).

Después, en el propio servidor:

```bash
echo | openssl s_client -connect 127.0.0.1:443 -servername launchpad.example.com 2>/dev/null \
  | openssl x509 -noout -subject -issuer
curl -sk --resolve launchpad.example.com:443:127.0.0.1 https://launchpad.example.com/api/health
```

Deberías ver `*.example.com`, un emisor con `(STAGING)` y `{"status":"ok"}`.

## 6. Firewall

Estas reglas impiden que una app desplegada llegue a los servicios de tu propio servidor. Ponlas **antes** de desplegar
nada.

```bash
sudo sh infra/host/launchpad-iptables.sh add
sudo sh infra/host/launchpad-iptables.sh status
```

Deberías ver cinco reglas, o seis si hizo falta abrir el puerto. El mensaje `INPUT no rechaza nada (…): no hace falta
abrir el 443` es normal.

**Que sobrevivan a un reinicio.** Las reglas se pierden al reiniciar el servidor. Este servicio las vuelve a poner después
de arrancar Docker:

```bash
sudo install -m 750 -o root -g root infra/host/launchpad-iptables.sh /usr/local/sbin/launchpad-iptables.sh
sudo tee /etc/systemd/system/launchpad-iptables.service >/dev/null <<'EOF'
[Unit]
Description=Reglas de iptables de Launchpad
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=LP_PORT=443
ExecStart=/usr/local/sbin/launchpad-iptables.sh add

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now launchpad-iptables.service
systemctl is-active launchpad-iptables.service    # active
```

**Comprueba el aislamiento de verdad**, desde un contenedor como el de una app. Crea contenedores y redes de prueba y los
borra al terminar; no cambia ninguna regla:

```bash
sudo sh infra/host/isolation-check.sh
```

Deberías ver al final `0 fallos`. Las líneas `INFO` son avisos: léelas, pero no son errores.

### Qué hace cada regla

`lp-+` son todas las redes de las apps, `ld-+` las de sus bases de datos y `docker0` la que usan los builds.

| Cadena        | Regla                                                     | Para qué                                                                                                   |
| ------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `INPUT`       | `-i lp-+ -j DROP`                                         | Las apps no llegan a los servicios del servidor (SSH, Docker…).                                            |
| `INPUT`       | `-i ld-+ -j DROP`                                         | Tampoco por la red de su base de datos.                                                                    |
| `DOCKER-USER` | `-i lp-+ -d 169.254.0.0/16 -j DROP`                       | Las apps no llegan a los metadatos de la nube, que pueden dar credenciales del servidor.                   |
| `DOCKER-USER` | `-i lp-+ -d 10.201.0.0/24 -j DROP`                        | Las apps no llegan a la red interna de Launchpad, donde Caddy tiene su API de administración.              |
| `DOCKER-USER` | `-i docker0 -d 169.254.169.254 -p tcp --dport 80 -j DROP` | Los builds no llegan a los metadatos de la nube. Afecta a cualquier contenedor en la red por defecto.      |
| `DOCKER-USER` | `-i lp-+ -m conntrack --ctstate DNAT -j DROP`             | **Opcional** (`LP_BLOCK_DNAT=1`). Las apps no llegan a los puertos que publiquen otros contenedores.       |
| `INPUT`       | `-p tcp --dport 443 -j ACCEPT`                            | Solo se añade si `INPUT` acaba rechazando el tráfico, como en las imágenes de algunos proveedores de nube. |

No cambian el tráfico de tus otros contenedores ni el de tu SSH. El script es idempotente (puedes repetirlo) y `remove`
quita solo sus reglas.

- **¿Activo la opcional?** Sí, si en el servidor hay otros contenedores con puertos publicados (una base de datos, un
  panel) y tus apps no tienen que hablar con ellos. Usa `sudo LP_BLOCK_DNAT=1 sh infra/host/launchpad-iptables.sh add` y
  añade `Environment=LP_BLOCK_DNAT=1` al servicio.
- **¿Usas otro puerto?** Pon `LP_PORT` en todas las órdenes, también en `remove`:
  `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh add`.

### Qué no cubren

- **Los segundos del arranque.** Las reglas se ponen después de Docker: al reiniciar el servidor, las apps pueden estar un
  momento en marcha sin ellas.
- **Nadie avisa si faltan.** Ni el panel ni el worker lo miran. Después de reiniciar o actualizar Docker, o de tocar otro
  firewall, ejecuta `status`; si falta alguna, `sudo systemctl restart launchpad-iptables.service`.
- **Puertos publicados por otros contenedores.** Sin la regla opcional, una app llega, por ejemplo, a un Postgres ajeno
  publicado en `0.0.0.0:5432`. Publícalos en `127.0.0.1` o activa la regla.
- **Llamadas de una app a otra por su dominio público: no cuentes con ellas.** Si la IP pública está en la propia interfaz
  del servidor, como en muchos VPS, la regla de `10.201.0.0/24` ya las corta, con la opcional o sin ella. Si tu proveedor
  traduce la IP pública a una privada, el paquete sale y vuelve por fuera, y no se corta. Esto sale de analizar las
  reglas, no de una prueba en los dos casos.
- **La red privada del servidor.** Las apps pueden llegar a otras máquinas de esa red.
- **IPv6.** Las redes de las apps son solo IPv4. Si activas IPv6 en Docker, estas reglas no lo cubren.
- **`firewalld` (Fedora, RHEL y derivados).** Sin probar. Al recargarlo pueden perderse las reglas: comprueba `status`.
- **El modo `nftables` de Docker.** Es opcional y experimental desde Docker 29. No tiene la cadena `DOCKER-USER`, así que
  el script se detiene con `falta la cadena DOCKER-USER`. Usa el modo por defecto, `iptables`.

## 7. Pasar al certificado real

```bash
sed -i 's/^LP_TLS_MODE=.*/LP_TLS_MODE=production/' .env
lp up -d caddy
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
```

Espera otra vez a `certificate obtained successfully`. Después, **desde tu ordenador**:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://launchpad.example.com/api/health
```

Deberías ver `200`. Abre `https://launchpad.example.com`: aparece la pantalla de acceso, sin avisos del navegador. Entra
con tu usuario.

¿Funciona en el servidor pero no desde fuera? Casi siempre es el firewall del proveedor:
[El panel no abre desde fuera](troubleshooting.md#el-panel-no-abre-desde-fuera).

## 8. Primer despliegue

Para comprobar la instalación, publica un sitio de ejemplo de GitHub. En el panel, **Crear proyecto**:

| Campo                 | Valor                                    |
| --------------------- | ---------------------------------------- |
| Nombre                | `prueba`                                 |
| Repositorio de GitHub | `https://github.com/octocat/Spoon-Knife` |
| Rama                  | `main`                                   |
| Subdominio            | `prueba`                                 |

Deja lo demás como está.

1. Abre el proyecto y pulsa **Desplegar**. Verás el log en directo.
2. Espera a `Deploy completado: prueba.example.com sirve la versión nueva`.
3. Abre `https://prueba.example.com`. **Ya tienes una app publicada.**

Un subdominio sin proyecto responde 404 con «No hay ninguna aplicación publicada en esta dirección.»

**Ahora la tuya.** Con un `Dockerfile` en la raíz, Launchpad lo usa. Sin él, reconoce proyectos de Node y sitios
estáticos. Dos cosas que conviene saber antes:

- La app tiene que escuchar en el puerto que recibe en la variable `PORT`.
- Un `Dockerfile` propio debe terminar con un usuario sin privilegios (`USER node`, `USER 1000`…). Como `root` no se
  publica.

El resto (repos privados, variables, bases de datos…) está en la [guía de uso](usage.md).

## 9. Desplegar con cada `git push`

En un proyecto con un repo **tuyo**:

1. En el panel, en _Webhook de GitHub_, pulsa **Generar secreto**. Copia la _Payload URL_ y el secreto, que solo se enseña
   esa vez.
2. En GitHub, en el repo: _Settings → Webhooks → Add webhook_. Pega la URL y el secreto, elige _Content type_
   `application/json` y deja _Just the push event_.
3. GitHub manda un `ping`. En _Recent Deliveries_ deberías ver una respuesta `200`, y en el panel, «Verificado».
4. Haz un push a la rama del proyecto: ahora la respuesta es `202` y aparece un deploy nuevo en el historial.

¿Responde 401? Mira [El webhook responde 401](troubleshooting.md#el-webhook-responde-401).

## 10. Alertas en Discord (opcional)

Avisan de despliegues fallidos, apps y bases de datos caídas, reinicios repetidos y copias que fallan.

1. En Discord: _Ajustes del servidor → Integraciones → Webhooks → Nuevo webhook_ → copiar la URL.
2. En el `.env`, quita el `#` de `DISCORD_WEBHOOK_URL=` y pon esa URL. Es un secreto: quien la tenga puede escribir en tu
   canal.
3. Aplica el cambio: `lp up -d --no-deps worker`.
4. En el panel, **Alertas** → **Enviar prueba**. Deberías ver el mensaje en Discord.

## 11. Antes de darlo por terminado

- [ ] La `MASTER_KEY` está en tu gestor de contraseñas, fuera del servidor.
- [ ] Tienes una [copia fuera del servidor](backups.md#copia-externa). Las copias automáticas de las bases de datos se
      quedan en el mismo disco.
- [ ] `systemctl is-enabled launchpad-iptables.service` responde `enabled`.
- [ ] Si el token de Cloudflare caduca, tienes un recordatorio.

Cuando salga una versión nueva: [Actualizar](update.md).

## Prueba local sin dominio

Launchpad completo en una máquina Linux con Docker, por HTTP y accesible **solo desde esa máquina**. No hacen falta
dominio, Cloudflare ni firewall. El puerto 80 tiene que estar libre. Con Docker Desktop no está probado.

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
```

Crea el `.env` con este contenido exacto (los dos secretos se generan solos):

```bash
install -m 600 /dev/null .env
cat > .env <<EOF
LP_BASE_DOMAIN=localhost
LP_TLS_MODE=local
LP_HTTPS_PORT=80
LP_HTTPS_BIND=127.0.0.1
WEB_ORIGIN=http://launchpad.localhost
PUBLIC_BASE_URL=http://localhost
PANEL_URL=http://launchpad.localhost
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MASTER_KEY=$(openssl rand -base64 32)
EOF
```

`LP_HTTPS_BIND=127.0.0.1` es lo que lo cierra a tu máquina: no lo quites, porque la contraseña viaja sin cifrar.

Construye, prepara la base de datos, crea tu usuario y arranca:

```bash
lp build
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
lp run --rm api node dist/scripts/create-admin.mjs    # pregunta usuario y contraseña
lp up -d --wait
curl -s -H 'Host: launchpad.localhost' http://127.0.0.1/api/health
```

Deberías ver `{"status":"ok"}`. Abre `http://launchpad.localhost` y sigue el [paso 8](#8-primer-despliegue): la app
quedará en `http://prueba.localhost`. Usa Chrome, Edge o Firefox, que llevan `*.localhost` a tu propia máquina.

Los webhooks no funcionan así, porque GitHub no llega a tu máquina. Para retirarlo todo, [Desinstalar](#desinstalar).

## Desinstalar

> **Borra también todas las apps, sus bases de datos y sus copias.** No hay vuelta atrás. Si quieres conservar algo, haz
> antes una [copia externa](backups.md#copia-externa) y sácala del servidor.

Con el `.env` en su sitio, porque Compose lo necesita. Si lo descargaste en otra carpeta, cambia `/opt/launchpad` por ella
también en la última orden:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
```

```bash
docker ps -aq --filter label=launchpad.managed=true | xargs -r docker rm -f -v
lp down -v
docker volume ls -q --filter label=launchpad.managed=true | xargs -r docker volume rm
docker network ls -q --filter label=launchpad.managed=true | xargs -r docker network rm
docker images -q --filter label=launchpad.project | sort -u | xargs -r docker rmi -f
docker rmi launchpad-caddy:prod launchpad-api:prod launchpad-worker:prod launchpad-web:prod
sudo sh infra/host/launchpad-iptables.sh remove
sudo systemctl disable --now launchpad-iptables.service        # si lo instalaste
sudo rm -rf /etc/systemd/system/launchpad-iptables.service /usr/local/sbin/launchpad-iptables.sh /var/lib/launchpad /opt/launchpad
```

- Con un puerto distinto del 443: `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh remove`.
- Si otro servicio tuyo está conectado a una red `launchpad-ext-…` ([rutas externas](usage.md#rutas-externas)),
  desconéctalo antes: Docker no borra una red en uso.
- Si alguna vez actualizaste, quedan las imágenes de la versión anterior:
  `docker image ls -q --filter reference='launchpad-*:anterior' | xargs -r docker rmi`.
- La caché de los builds es común a todo el servidor. Si quieres vaciarla: `docker builder prune`.

Comprobación: `docker ps -a` y `docker volume ls` ya no enseñan nada que empiece por `launchpad` ni por `lp-`.

Fuera del servidor quedan por borrar los dos registros DNS, el token de Cloudflare, los webhooks y tokens de GitHub y el
webhook de Discord.

## Qué se ha verificado

Con la versión 1.0.0, el 22 de diciembre de 2026, en un Docker limpio y aislado (`docker:29-dind`, x86_64) y en modo local
(HTTP). Las órdenes son las de estas guías, ejecutadas tal como están escritas.

| Qué                                                                                                                        | Resultado                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Instalar desde cero                                                                                                        | OK. Construir las cuatro imágenes y arrancar tardó unos 4 minutos en un PC x86_64.                                         |
| Firewall y aislamiento                                                                                                     | OK: 22 comprobaciones, 0 fallos. Repetir `add` no duplica reglas, y `remove` las quita todas.                              |
| Desplegar                                                                                                                  | OK: un sitio estático, una app de Node con base de datos y un Dockerfile por etapas con migración.                         |
| Push de GitHub, versión nueva y vuelta atrás                                                                               | OK, con las entregas de GitHub simuladas.                                                                                  |
| El worker muere a mitad de un despliegue, de una copia o de una restauración                                               | OK: no se pierde ningún dato y nada queda bloqueado.                                                                       |
| Reiniciar el servidor                                                                                                      | OK: el panel y las apps vuelven solos en unos 20 segundos. Las reglas del firewall no: para eso está su servicio (paso 6). |
| [Actualizar](update.md) desde la versión anterior, volver atrás y actualizar de nuevo                                      | OK. Al actualizar, las apps estuvieron 2 segundos sin responder.                                                           |
| [Copia externa](backups.md#copia-externa) y [recuperación](backups.md#recuperar-en-un-servidor-nuevo) en un servidor vacío | OK: vuelven la sesión, los proyectos, las variables, las apps y una base de datos de 200.000 filas.                        |
| [Cambiar la `MASTER_KEY`](configuration.md#cambiar-la-master_key)                                                          | OK.                                                                                                                        |
| [Desinstalar](#desinstalar)                                                                                                | OK: no queda nada de Launchpad, y otro servicio que había en la máquina sigue igual.                                       |

**Sin verificar en esa prueba**, porque necesita un dominio, credenciales o un servidor real:

- El certificado y el DNS de Cloudflare (pasos 2, 5 y 7), las entregas reales de GitHub y las alertas de Discord (pasos 9 y
  10). Funcionan en el servidor del autor con la versión anterior; en otro no se han probado.
- El servicio systemd del firewall (paso 6) y el cron de la copia externa: el entorno no tenía ni systemd ni cron.
- ARM64 en un servidor real. Emulado (QEMU), las cuatro imágenes se construyen, y la API, el panel, Caddy y las
  herramientas del worker funcionan. El servidor del autor es ARM64 y usa la versión anterior.
