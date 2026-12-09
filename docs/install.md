# Instalar Launchpad en tu servidor

Guía general para instalar Launchpad en un servidor Linux propio. Sale de la instalación real del autor (una VM
ARM64 de Oracle que comparte servidor con otros servicios) y se ha probado desde cero en un entorno limpio (ver
[qué se ha verificado](#qué-se-ha-verificado-de-esta-guía)).

> **Antes de empezar.** Launchpad es para **uso personal**: un solo administrador que despliega **sus propios
> repositorios de confianza**. Ejecuta el código de esos repos (su Dockerfile o su `npm run build`) en tu
> servidor, con el aislamiento de Docker (no el de una máquina virtual). No lo uses para desplegar código de
> terceros ni lo abras a otros usuarios. Ver [Limitaciones](#limitaciones).

En los ejemplos, `example.com` es tu dominio y `/opt/launchpad` la carpeta de instalación: cámbialos por los tuyos.

## 1. Requisitos

| Requisito     | Detalle                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sistema       | Linux con Docker. En producción, Ubuntu (ARM64); la prueba desde cero se hizo en el Docker oficial «dind» (Alpine, x86_64, Docker 29.10). El worker lee `/proc` del host: **no** sirve Docker Desktop (Windows/macOS) para producción.                                                                                                                                                  |
| Arquitectura  | `x86_64` (amd64) o `aarch64` (arm64). Todas las imágenes son multi-arch; el CI construye y prueba en las dos.                                                                                                                                                                                                                                                                           |
| Docker        | Docker Engine **28.0 o posterior** (las redes de las BD gestionadas usan `gateway_mode_ipv4=isolated`), con los plugins **Compose v2** y **Buildx**. Comprueba: `docker version`, `docker compose version`, `docker buildx version`.                                                                                                                                                    |
| Recursos      | Launchpad en reposo (Caddy, API, worker, panel, Postgres y Redis) usa unos 300 MB de RAM (medido en la prueba desde cero). Súmale tus apps (512 MB y 0,5 CPU por app por defecto) y los builds, que son los que más memoria piden. Disco: 1,3 GB de imágenes de Launchpad y unos 4 GB de caché de build tras construirlas (medido; se libera con `docker builder prune`), más tus apps. |
| Dominio y DNS | Un dominio cuya zona DNS esté en **Cloudflare** (plan gratuito válido). El certificado comodín `*.example.com` se pide por DNS-01 y Cloudflare es el único proveedor DNS incluido en la imagen de Caddy. Sin dominio, solo la [prueba local en HTTP](#prueba-local-sin-dominio).                                                                                                        |
| Puertos       | Entrante: solo el HTTPS de Caddy (443 por defecto, configurable) y tu SSH. **Nunca** abras 2019 (Admin API de Caddy), 4000 (API), 5432 (Postgres) ni 6379 (Redis): ninguno se publica en el host. El 80 no se usa.                                                                                                                                                                      |
| Redes libres  | Launchpad usa nombres y rangos fijos: proyecto Compose `launchpad`, contenedor `launchpad-caddy`, redes `lp-control` (10.201.0.0/24) y `lp-data`, y los rangos 10.202.0.0/16 (apps), 10.203.0.0/16 (BD gestionadas) y 10.204.0.0/16 (rutas externas). No pueden solaparse con redes existentes. **Una instalación por servidor.**                                                       |
| Permisos      | Un usuario con acceso a Docker (grupo `docker` o `sudo`) y `sudo` para la carpeta de `/var/lib/launchpad` y el firewall.                                                                                                                                                                                                                                                                |

Comprueba los rangos de red antes de seguir (solo lectura):

```bash
docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
ip -4 route
```

## 2. Descargar

```bash
sudo mkdir -p /opt/launchpad && sudo chown "$USER" /opt/launchpad
git clone https://github.com/xavki/launchpad.git /opt/launchpad
cd /opt/launchpad
```

## 3. Secretos y `.env`

Genera los secretos (cada orden imprime un valor nuevo; cópialo en el `.env`, no lo pegues en ningún otro sitio):

```bash
openssl rand -hex 24       # POSTGRES_PASSWORD (hex: sin / + = que romperían la DATABASE_URL)
openssl rand -base64 32    # MASTER_KEY (32 bytes en base64)
```

> **Guarda la `MASTER_KEY` fuera del servidor** (gestor de contraseñas). Cifra los secretos de los webhooks, las
> variables de entorno, los tokens de repos privados y las contraseñas de las BD gestionadas. Sin ella no se
> pueden descifrar, ni siquiera restaurando una copia de la BD.

Token de Cloudflare: _My Profile → API Tokens → Create Token → Edit zone DNS_, con permiso **Zone → DNS → Edit**
limitado a **tu zona** (nada más).

Crea el `.env` con permisos restringidos y edítalo (no lo muestres en la terminal con `cat`, `env` ni
`docker compose config`):

```bash
cd /opt/launchpad
touch .env && chmod 600 .env
nano .env
```

```dotenv
# Caddy y certificados (empieza en staging; ver el paso 7)
LP_TLS_MODE=staging
LP_BASE_DOMAIN=example.com
LP_ACME_EMAIL=tu-correo@example.com
LP_HTTPS_PORT=443
# LP_HTTPS_BIND=0.0.0.0     # una IP concreta si otro proceso ocupa ya 0.0.0.0:443 (p. ej. Tailscale)
CLOUDFLARE_API_TOKEN=<token de Cloudflare>

# Postgres propio de Launchpad (la misma contraseña en las dos líneas)
POSTGRES_PASSWORD=<openssl rand -hex 24>
DATABASE_URL=postgres://launchpad:<la misma contraseña>@postgres:5432/launchpad
REDIS_URL=redis://redis:6379

# API y worker
WEB_ORIGIN=https://launchpad.example.com
PUBLIC_BASE_URL=https://example.com
BASE_DOMAIN=example.com
CADDY_ADMIN_URL=http://10.201.0.2:2019
CADDY_CONTAINER=launchpad-caddy
MASTER_KEY=<openssl rand -base64 32>
PANEL_URL=https://launchpad.example.com
# Subdominios que ya usan otros servicios de tu dominio (ningún proyecto podrá pedirlos):
# RESERVED_SUBDOMAINS=www,blog
```

- El panel vive siempre en `launchpad.<BASE_DOMAIN>` y cada app en `<subdominio>.<BASE_DOMAIN>`.
- Si usas otro puerto que el 443, añádelo a `WEB_ORIGIN`, `PUBLIC_BASE_URL` y `PANEL_URL`
  (`https://launchpad.example.com:8443`).
- Todas las variables opcionales (límites de CPU/RAM, limpieza de imágenes, alertas...) están explicadas en
  [`.env.example`](../.env.example).

Comprobaciones que **no** muestran valores:

```bash
ls -l .env                         # -rw------- (solo tu usuario)
grep -c '<' .env                   # 0: no queda ningún hueco sin rellenar
grep -oE '^[A-Z_]+=' .env | sort   # solo los nombres
```

## 4. DNS en Cloudflare

En la zona de tu dominio, dos registros hacia la IP pública del servidor, con el proxy **desactivado** (_DNS only_,
nube gris): con el proxy de Cloudflare, los visitantes recibirían su certificado en vez del de Caddy.

| Tipo | Nombre      | Contenido         | Proxy    |
| ---- | ----------- | ----------------- | -------- |
| A    | `launchpad` | IP de tu servidor | DNS only |
| A    | `*`         | IP de tu servidor | DNS only |

Los registros que ya tengas (`www`, `blog`...) tienen prioridad sobre el comodín y no cambian. Comprobación:
`nslookup launchpad.example.com 1.1.1.1` y `nslookup cualquiera.example.com 1.1.1.1` devuelven tu IP.

## 5. Construir, base de datos y migraciones

```bash
cd /opt/launchpad
sudo mkdir -p /var/lib/launchpad/diskprobe      # el worker mide el disco del host con esta carpeta vacía
docker compose -f docker-compose.prod.yml build  # api, worker, web y caddy (varios minutos la primera vez)
docker compose -f docker-compose.prod.yml up -d postgres redis
docker compose -f docker-compose.prod.yml run --rm api node db/dist/migrate.mjs   # «Migraciones aplicadas»
```

## 6. Firewall

Reglas que aíslan las apps desplegadas del propio servidor. Script: [`infra/host/launchpad-iptables.sh`](../infra/host/launchpad-iptables.sh)
(necesita `root`; es idempotente y solo quita sus propias reglas).

| Cadena        | Regla                                         | Para qué                                                                    |
| ------------- | --------------------------------------------- | --------------------------------------------------------------------------- |
| `INPUT`       | `-i lp-+ -j DROP`                             | Las apps no llegan a servicios del host (SSH, Docker...).                   |
| `INPUT`       | `-i ld-+ -j DROP`                             | Tampoco por la red de su BD gestionada.                                     |
| `DOCKER-USER` | `-i lp-+ -d 169.254.0.0/16 -j DROP`           | Las apps no llegan a los metadatos de la nube.                              |
| `DOCKER-USER` | `-i lp-+ -d 10.201.0.0/24 -j DROP`            | Las apps no llegan a la red de control (Admin API de Caddy).                |
| `DOCKER-USER` | `-i lp-+ -m conntrack --ctstate DNAT -j DROP` | **Opcional** (`LP_BLOCK_DNAT=1`): puertos publicados de otros contenedores. |
| `INPUT`       | `-p tcp --dport 443 ... -j ACCEPT`            | Solo si `INPUT` acaba en `REJECT`/`DROP` (algunas imágenes cloud).          |

**Alcance.** Las cuatro primeras solo afectan al tráfico que entra por las interfaces `lp-*` y `ld-*`, que crea el
worker para las apps y sus BD. No cambian el tráfico de tus otros contenedores ni el de tu SSH. La regla DNAT
también corta las llamadas de una app a otra app por su dominio público, por eso va desactivada por defecto.
La del puerto no hace falta en la mayoría de servidores (Docker reenvía los puertos publicados por `FORWARD`).
El firewall de tu proveedor (Security Group, Security List...) debe permitir el puerto HTTPS.

```bash
sudo LP_PORT=443 sh infra/host/launchpad-iptables.sh add
sudo sh infra/host/launchpad-iptables.sh status
```

**Que sobrevivan a un reinicio.** Las reglas de iptables se pierden al reiniciar el servidor (comprobado en la prueba
desde cero): instálalas como servicio systemd que se ejecute después de Docker:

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
```

**Vuelta atrás:** `sudo LP_PORT=443 sh infra/host/launchpad-iptables.sh remove` y, si instalaste el servicio,
`sudo systemctl disable --now launchpad-iptables.service`.

Comprobar el aislamiento real desde una red de app (crea contenedores de prueba propios y los borra; no cambia
reglas): `sudo sh infra/vm/phase8-isolation-check.sh`. Con la regla DNAT desactivada da **1 fallo esperado**
(`falta: ... --ctstate DNAT -j DROP`).

## 7. Arrancar y comprobar HTTPS

Con `LP_TLS_MODE=staging` (certificado de **pruebas** de Let's Encrypt, para no gastar sus límites si algo falla):

```bash
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'   # Ctrl+C para salir
```

Espera a `certificate obtained successfully` para `*.example.com` (la propagación del TXT puede tardar varios
minutos). Comprobación en el servidor:

```bash
echo | openssl s_client -connect 127.0.0.1:443 -servername launchpad.example.com 2>/dev/null \
  | openssl x509 -noout -subject -issuer       # CN=*.example.com, emisor con «(STAGING)»
curl -sk --resolve launchpad.example.com:443:127.0.0.1 https://launchpad.example.com/api/health   # {"status":"ok"}
```

Después cambia a producción: en el `.env`, `LP_TLS_MODE=production`, y

```bash
docker compose -f docker-compose.prod.yml up -d caddy
curl -s -o /dev/null -w '%{http_code}\n' https://launchpad.example.com/api/health   # 200, desde fuera
```

## 8. Administrador

Contraseña de al menos 12 caracteres. Se lee sin eco y se pasa por variable al contenedor (no queda en el
historial ni en los argumentos del proceso):

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
docker compose -f docker-compose.prod.yml run --rm -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD \
  api node dist/scripts/create-admin.mjs
unset ADMIN_PASSWORD
```

Para cambiar la contraseña (cierra todas las sesiones), la misma orden con `--reset` al final. También hay un modo
interactivo (sin `ADMIN_PASSWORD`), pero no se ha probado con una terminal real: usa esta vía.

Entra en `https://launchpad.example.com`.

## 9. Primer despliegue de prueba

1. **Nuevo proyecto**: un repo público tuyo (`https://github.com/<usuario>/<repo>`), rama, subdominio y el puerto
   en el que escucha la app. Si el repo tiene `Dockerfile`, se usa; si no, Launchpad detecta Node o un sitio
   estático. Para un repo privado, añade después un token de GitHub de solo lectura en la página del proyecto.
2. **Desplegar** y abre el deploy: verás el log del build en directo hasta `Deploy completado`.
3. `https://<subdominio>.example.com` responde. Un subdominio sin proyecto devuelve 404.

## 10. Webhook de GitHub (deploy con cada push)

En la página del proyecto → _Webhook de GitHub_ → **Generar secreto**: muestra la URL y el secreto, que **solo se
ve en ese momento**. En
GitHub → repo → _Settings → Webhooks → Add webhook_: esa URL, _Content type_ `application/json`, el secreto y solo
el evento _push_. Cada push a la rama configurada construye su HEAD. Comprueba la entrega en _Recent Deliveries_
(respuesta `202`).

## 11. Alertas a Discord (opcional)

En Discord → _Ajustes del servidor → Integraciones → Webhooks → Nuevo webhook_ → copiar la URL. En el `.env`:
`DISCORD_WEBHOOK_URL=<url>` (solo se aceptan URLs de Discord). Recrea el worker:
`docker compose -f docker-compose.prod.yml up -d --no-deps worker`. En el panel → **Alertas** → **Enviar prueba**.

## 12. Copias de seguridad

Qué hay que guardar **fuera del servidor**:

| Qué                        | Cómo                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `MASTER_KEY` y el `.env`   | En tu gestor de contraseñas (una vez, y tras cada cambio).                                                                     |
| BD de Launchpad            | `pg_dump` (abajo): proyectos, historial, variables cifradas, usuarios.                                                         |
| BD gestionadas de tus apps | El panel hace una copia diaria (03:00) en el volumen `launchpad_lp-backups` y permite descargarlas. Copia esos ficheros fuera. |

```bash
cd /opt/launchpad
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U launchpad -Fc launchpad \
  > ~/launchpad-$(date +%F).dump
chmod 600 ~/launchpad-*.dump
```

Las imágenes de las apps no hace falta guardarlas: se reconstruyen desde sus repos.

## 13. Actualizar

```bash
cd /opt/launchpad
git pull
docker compose -f docker-compose.prod.yml build api worker web caddy
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U launchpad -Fc launchpad > ~/launchpad-pre-update-$(date +%F).dump
docker compose -f docker-compose.prod.yml run --rm api node db/dist/migrate.mjs
docker compose -f docker-compose.prod.yml up -d
```

Las apps siguen sirviendo mientras se recrean la API, el worker y el panel; al recrear Caddy hay un corte de
segundos (el worker vuelve a registrar las rutas en la siguiente reconciliación, cada 30 s como máximo).

## 14. Recuperación

**Tras un reinicio** no hay que hacer nada: los contenedores tienen `restart: unless-stopped` y el worker vuelve a
registrar en Caddy las rutas de las apps en marcha.

**En un servidor nuevo** (o tras perder el disco), con el mismo `.env` (sobre todo la misma `MASTER_KEY`) y una copia:

```bash
# Pasos 2, 3, 5 y 6 de esta guía, y después:
docker compose -f docker-compose.prod.yml up -d --wait postgres
docker compose -f docker-compose.prod.yml exec -T postgres pg_restore -U launchpad -d launchpad --clean --if-exists \
  < ~/launchpad-AAAA-MM-DD.dump
docker compose -f docker-compose.prod.yml run --rm api node db/dist/migrate.mjs
docker compose -f docker-compose.prod.yml up -d
```

Vuelven el administrador, los proyectos, el historial y las variables. Las imágenes no: en cada proyecto,
**Desplegar** vuelve a construirlo. Las BD gestionadas se restauran desde su copia en el panel.

## Prueba local sin dominio

Para ver Launchpad funcionando antes de tener dominio (o en una máquina de pruebas), en **HTTP, sin TLS**. No hay
modo de TLS local: es solo para probar, nunca para exponerlo a Internet.

En el `.env`, en lugar del bloque de Caddy del paso 3:

```dotenv
LP_TLS_MODE=local
LP_BASE_DOMAIN=localhost
LP_HTTPS_PORT=80          # en modo local Caddy escucha en el 80 del contenedor
WEB_ORIGIN=http://launchpad.localhost
PUBLIC_BASE_URL=http://localhost
BASE_DOMAIN=localhost
PANEL_URL=http://launchpad.localhost
```

El resto igual (sin `CLOUDFLARE_API_TOKEN` ni `LP_ACME_EMAIL`: Compose avisará de que no están definidas, y en
modo local no importa). Pasos 5, 8 y 9; el panel queda en
`http://launchpad.localhost` y cada app en `http://<subdominio>.localhost` (los navegadores resuelven
`*.localhost` a la propia máquina). Desde otra máquina no funciona sin DNS propio.

## Limitaciones

Las del [README](../README.md#limitaciones-conocidas), y además, para quien instala:

- **Solo repos de confianza.** El aislamiento es el de Docker (sin `userns-remap` ni gVisor): un escape del
  contenedor daría acceso al servidor. El worker tiene el socket de Docker, que equivale a root en el host.
- **Un solo administrador, una instalación por servidor**, con nombres y rangos de red fijos.
- **HTTPS solo con Cloudflare** como DNS (DNS-01 para el comodín). Otro proveedor exige recompilar Caddy con su
  módulo y adaptar las plantillas de `infra/caddy`.
- **Repos privados solo de GitHub** por HTTPS con token.
- Las copias de las BD se quedan en el mismo disco hasta que tú las saques.

## Qué se ha verificado de esta guía

Prueba desde cero del 2026-12-09, en un Docker limpio y aislado (`docker:29-dind`, x86_64), con los ficheros del
repositorio y un `.env` nuevo generado allí, en **modo local (HTTP)**:

| Paso                                                                   | Resultado                                                                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Build de las cuatro imágenes y migraciones (paso 5)                    | OK (Caddy ~3 min, API ~3 min).                                                                      |
| Firewall (paso 6)                                                      | OK: añadir, idempotencia, `REJECT` final, `remove`; comprobación de aislamiento 21/21.              |
| Arranque, panel y 404 de un subdominio sin proyecto                    | OK.                                                                                                 |
| Administrador y login (paso 8)                                         | OK con `ADMIN_USERNAME`/`ADMIN_PASSWORD`.                                                           |
| Primer despliegue (paso 9): build, healthcheck, ruta y logs en directo | OK (repo público estático).                                                                         |
| Copia y recuperación en una BD vacía (pasos 12 y 14)                   | OK: sesión, proyecto y ruta de vuelta.                                                              |
| Reinicio del servidor                                                  | OK: todo vuelve solo y la app responde en segundos; las reglas de iptables no (de ahí el servicio). |

**Sin verificar en esta prueba** (necesitan un dominio, credenciales o un servidor real que no se usaron): HTTPS con
certificado de staging y de producción (paso 7), DNS de Cloudflare (paso 4), webhook de GitHub (paso 10), alertas a
Discord (paso 11), el servicio systemd del firewall (sin systemd en el entorno de prueba), la actualización (paso
13; el mismo procedimiento se usa en la instalación del autor) y ARM64 (lo cubre el CI y la instalación del autor).
