# Despliegue y pruebas manuales

> **Estado:** Launchpad todavía **no** se ha desplegado en la VM de Oracle (eso es la Fase 8).
> Este documento cubre lo que se puede hacer y verificar en local, y prepara la Fase 8.

## 1. Probar en local (Windows + Docker Desktop)

Requisitos: Docker Desktop arrancado, Node 24, pnpm.

```bash
pnpm install
cp .env.example .env            # si aún no lo tienes; revisa las variables de la Fase 3
pnpm db:up                      # Postgres + Redis (127.0.0.1)
docker compose -f docker-compose.dev.yml up -d --build caddy caddy-admin
pnpm db:migrate
pnpm dev                        # API :4000 + panel :5173 + worker
```

Variables relevantes en `.env` para usar el panel **a través de Caddy**:

```dotenv
WEB_ORIGIN=http://launchpad.localhost:8080
PUBLIC_BASE_URL=http://localhost:8080
BASE_DOMAIN=localhost
CADDY_ADMIN_URL=http://127.0.0.1:2019
CADDY_CONTAINER=launchpad-caddy
```

(Con `WEB_ORIGIN=http://localhost:5173` sigues pudiendo usar el panel directamente en Vite; las apps
se abren igualmente en `http://<subdominio>.localhost:8080`).

Pruebas manuales:

1. Abre `http://launchpad.localhost:8080` (Chrome y Firefox resuelven `*.localhost` a 127.0.0.1) e
   inicia sesión. En las DevTools, la cookie debe ser `__Host-lp_session` con `Path=/`.
2. Crea un proyecto (por ejemplo `xavki/portfolio`) y pulsa **Desplegar**. En el log verás:
   build → `Arrancando lp-app-…` → `Comprobación de disponibilidad…` → `Ruta … → lp-app-…` →
   `Deploy completado`. Estado: **En marcha**.
3. Abre el enlace del proyecto (`http://<subdominio>.localhost:8080`).
4. **Sin caída:** con la app abierta, ejecuta en una terminal
   `while true; do curl -s -o /dev/null -w '%{http_code}\n' http://<subdominio>.localhost:8080/; sleep 0.1; done`
   y vuelve a desplegar. Todas las respuestas deben ser `200`.
5. **Parar** → la URL muestra la página "Aplicación detenida" (HTTP 503). **Arrancar** → vuelve.
6. **Borrar** el proyecto → la URL da 404 y el contenedor y la red desaparecen
   (`docker ps -a --filter label=launchpad.managed=true`, `docker network ls | grep lp-`).
7. **Reinicio de Caddy:** `docker restart launchpad-caddy` → en ≤30 s (reconciliación) la app vuelve a
   responder.

### Problema conocido de Docker Desktop (solo desarrollo)

Si **se reinicia** el contenedor de Caddy mientras está conectado a redes de proyectos, Docker Desktop
puede reenviar el puerto publicado (8080/8443) a la IP de Caddy en una de esas redes en lugar de la red
de control. Si luego se borra esa red (al borrar el proyecto), `127.0.0.1:8080` deja de responder
(`curl` devuelve `000`), aunque Caddy funciona por dentro. Comprobado; no es determinista, y
`gw_priority` no lo evita en Docker Desktop.

Solución: `docker compose -f docker-compose.dev.yml up -d --force-recreate caddy caddy-admin` (el
worker vuelve a conectar las redes y restaura las rutas en la siguiente reconciliación).

En un `dockerd` de Linux (dind) el mismo escenario funciona: 5 reinicios seguidos y el borrado de una
red de proyecto, y el puerto siguió respondiendo siempre. Hay que confirmarlo en la VM en la Fase 8.

## 2. Validar el certificado de STAGING (comodín por DNS-01)

Se hace **desde local**: DNS-01 no necesita que Let's Encrypt llegue a tu máquina. **No** toca la
VM ni cambia ningún registro DNS visible (Caddy crea y borra un TXT temporal
`_acme-challenge.example.com`, que es exactamente para lo que sirve el token).

### 2.1 Crear el token (Cloudflare)

1. Cloudflare → _My Profile_ → _API Tokens_ → _Create Token_ → plantilla **Edit zone DNS**.
2. _Permissions_: **Zone → DNS → Edit** (solo ese).
3. _Zone Resources_: **Include → Specific zone → example.com**.
4. (Recomendado) _TTL_: fecha de caducidad. _Client IP Address Filtering_: tu IP (y más tarde la de la VM).
5. Copia el token. **Solo** va en tu `.env` local (está en `.gitignore`); nunca en el repo, en la
   imagen, en logs ni en mensajes.

### 2.2 Pedir el certificado de staging

En `.env`:

```dotenv
LP_TLS_MODE=staging
LP_BASE_DOMAIN=example.com
LP_ACME_EMAIL=tu-correo@example.com
CLOUDFLARE_API_TOKEN=<el token>
```

```bash
docker compose -f docker-compose.dev.yml up -d --build --force-recreate caddy caddy-admin
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
```

Espera a ver `certificate obtained successfully` para `*.example.com` (normalmente < 1-2 min). Si el
token tiene un formato inválido, el contenedor sale con
`CLOUDFLARE_API_TOKEN no tiene formato de token de Cloudflare (no se muestra su valor)`.

### 2.3 Comprobarlo

```bash
# 1. El certificado servido para launchpad.example.com y para un subdominio cualquiera:
for h in launchpad.example.com prueba.example.com; do
  echo | openssl s_client -connect 127.0.0.1:8443 -servername $h 2>/dev/null \
    | openssl x509 -noout -subject -issuer -ext subjectAltName -dates
done
```

Resultado esperado: `subject=CN=*.example.com`, `subjectAltName: DNS:*.example.com` y un emisor de
**staging** de Let's Encrypt (el nombre contiene `(STAGING)`, p. ej. `(STAGING) ...`). Los
navegadores **no** confían en él: es lo correcto para staging.

```bash
# 2. HTTPS de extremo a extremo (resolviendo el nombre a 127.0.0.1, sin tocar el DNS):
curl -sk --resolve launchpad.example.com:8443:127.0.0.1 -o /dev/null -w '%{http_code}\n' https://launchpad.example.com:8443/api/health
curl -sk --resolve nada.example.com:8443:127.0.0.1 -o /dev/null -w '%{http_code}\n' https://nada.example.com:8443/   # 404

# 3. Persistencia: tras reiniciar, Caddy reutiliza el certificado del volumen (no pide otro).
docker restart launchpad-caddy
docker logs launchpad-caddy 2>&1 | tail -30 | grep -Ei 'obtain|load|certificate'
# No debe aparecer un "obtaining certificate" nuevo para *.example.com.
```

`-k` es necesario porque la CA de staging no es de confianza. Para validar la cadena sin `-k`, descarga
las raíces de staging (`https://letsencrypt.org/docs/staging-environment/`) y usa `--cacert`.

### 2.3b Si falla con «timed out waiting for record to fully propagate»

Pasó el 2026-11-26 con example.com: `could not get certificate from issuer … timed out waiting for record to
fully propagate; verify DNS provider configuration is correct - last error: <nil>`, cada ~2 min.

**Causa (medida):**

- Caddy crea el TXT `_acme-challenge` sin error y, antes de pedir la validación, espera a verlo en los
  nameservers **autoritativos** de la zona (`<ns1>`/`<ns2>.ns.cloudflare.com`). `last error: <nil>` significa
  justo eso: las consultas funcionaban, pero el TXT aún no aparecía.
- Un TXT de prueba creado con la API de Cloudflare tardó **~206 s** en verse en los dos nameservers autoritativos (y ~119 s en el
  único intento que salió bien), más que el plazo por defecto de Caddy (`propagation_timeout`, 2 min).
- Más tarde, la misma operación tardó ~15 s: la propagación de Cloudflare es variable.
- **No** era un problema de permisos del token: el token crea y borra el registro sin error.

**Corrección:** `propagation_timeout: "10m"` en el reto DNS de las plantillas de staging y producción
(`infra/caddy/generate-templates.mjs`). Caddy sigue comprobando cada pocos segundos, así que no retrasa nada
cuando la propagación es rápida. No hace falta `propagation_delay`.

**Cómo diagnosticarlo otra vez** (sin mostrar el token):

```bash
# Logs de depuración en caliente (vuelven a INFO al recrear el contenedor). Se ven "creating DNS record",
# cada "checking DNS propagation" y, si va bien, "challenge accepted" y "certificate obtained successfully".
curl -X PATCH -H 'Content-Type: application/json' -d '"DEBUG"' http://127.0.0.1:2019/config/logging/logs/default/level

# Durante un intento: ¿ven el TXT los nameservers autoritativos?
docker run --rm busybox:1.37 nslookup -type=TXT _acme-challenge.example.com <ns1>.ns.cloudflare.com
```

**Sobre el token:** si se creó como _Account API Token_ (en la cuenta, no en _My Profile_), funciona igual,
pero `GET /user/tokens/verify` responde `401 Invalid API Token`. Se verifica con
`GET /accounts/<account_id>/tokens/verify`. El permiso necesario sigue siendo **Zone → DNS → Edit** en la zona
example.com. Recomendado: ponerle caducidad (el actual no la tiene).

**Al repetir la prueba:** borrar solo el certificado no basta para ver otra vez el reto DNS-01. Let's Encrypt
reutiliza durante unos 30 días la autorización ya validada de la cuenta y emite sin reto. Para forzar el reto
en staging hay que borrar también la cuenta de staging del volumen
(`/data/caddy/acme/acme-staging-v02.api.letsencrypt.org-directory`). **Nunca hagas esto en producción** sin
motivo: los fallos de validación y los certificados duplicados cuentan para los límites de Let's Encrypt.

### 2.4 Volver a local

Quita `LP_TLS_MODE` (o pon `local`) y recrea Caddy. El volumen `caddydata` conserva la cuenta y el
certificado de staging; no molestan. Para borrarlos: `docker volume rm launchpad-dev_caddydata`.

**Producción** (`LP_TLS_MODE=production`) se usará en la Fase 8, en la VM. Es una plantilla
**separada** que solo difiere en la CA (lo comprueba un test).

## 3. Persistencia de certificados

- Caddy guarda certificados, claves y la cuenta ACME en `/data/caddy` (`XDG_DATA_HOME=/data`) → volumen
  `caddydata`. **Debe ser persistente**: sin él, cada reinicio pediría un certificado nuevo, y Let's
  Encrypt limita a 5 certificados idénticos por semana.
- Staging y producción se guardan en carpetas distintas dentro del volumen (por CA), así que no se mezclan.
- La configuración de rutas de la Admin API **no** se persiste (sin `--resume`): al arrancar, el
  worker la reconstruye desde la BD.
- Renovación: Caddy renueva solo, con ~30 días de margen, usando el mismo token (por eso el token debe
  seguir siendo válido mientras el servidor exista).

## 3b. Webhooks de GitHub (Fase 4)

### MASTER_KEY

```bash
openssl rand -base64 32        # o: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Ponla en `MASTER_KEY` **en el entorno de la API y del worker** (desde la Fase 5; en desarrollo, `.env`,
que leen los dos). Guarda una copia fuera del servidor (gestor de contraseñas). Sin ella, los secretos de
los webhooks y las variables de entorno no se pueden descifrar. Rotación: `docs/security.md`.

### Configurar el webhook de un proyecto

1. En el panel, en la página del proyecto → **Webhook de GitHub** → **Generar secreto**. Copia la
   _Payload URL_ y el secreto: el secreto **solo se muestra esa vez**.
2. En GitHub, en el repositorio → _Settings → Webhooks → Add webhook_:
   - **Payload URL:** la del panel (`https://launchpad.example.com/api/webhooks/github/<id>`).
   - **Content type:** `application/json` (con `x-www-form-urlencoded`, la API responde 415).
   - **Secret:** el secreto generado.
   - **Events:** _Just the push event_.
3. GitHub envía un `ping`. El panel lo marca como **Verificado** y lo muestra en las últimas entregas.

Hasta la Fase 8 Launchpad no tiene URL pública, así que GitHub no puede llegar a él (decisión aprobada:
probar con GitHub real en la Fase 8). En local, las entregas se simulan con el mismo formato y la misma
firma:

```bash
LP_WEBHOOK_SECRET=<secreto> pnpm --filter @launchpad/api webhook:send -- \
  --url http://launchpad.localhost:8080/api/webhooks/github/<projectId> \
  --repo xavki/portfolio --ref refs/heads/main          # --event ping, --delivery <guid> para repetir
```

### Rollback

En el historial del proyecto, **Volver** en una versión que estuvo en marcha → confirmar. Se crea un
deploy `rollback` que reutiliza su imagen, sin cortar la versión actual hasta que la anterior está
lista. **Los deploys automáticos quedan pausados**: reanúdalos desde el aviso de la página del proyecto
cuando quieras que los pushes vuelvan a desplegar.

## 3c. Variables de entorno (Fase 5)

En la página del proyecto → **Variables de entorno**:

- **Añadir variable:** nombre, ámbito y valor. Con un prefijo público (`VITE_`, `NEXT_PUBLIC_`...) se
  propone `build`; si no, `runtime`. Una variable de build que parece un secreto pide confirmación.
- **Importar .env:** pega el contenido, revisa la vista previa (ámbito por variable, errores por número
  de línea, nombres reservados) y confirma. Las que ya existen se sobrescriben.
- Guardar **no aplica nada**. El aviso «cambios sin aplicar» ofrece **Aplicar** (misma imagen, sin caída,
  solo variables runtime) o **Desplegar de nuevo** si cambiaron variables de build.

Base de datos de la app: usa una externa con `DATABASE_URL` (runtime). Una de la misma VM no debe ser
accesible, pero **hoy no está garantizado**: un puerto publicado de otro contenedor o un servicio del host se
alcanzan hasta que se apliquen en la VM las reglas de la Fase 8, incluida la regla DNAT (ver
`docs/security.md` → «Bases de datos de las apps»).

Comprobaciones que se pueden repetir:

```bash
# Una app desplegada consulta una Postgres externa por Internet (test opcional, Docker y Caddy reales).
LP_TEST_EXTERNAL_DATABASE_URL='postgres://usuario:clave@host:5432/bd' \
  pnpm --filter @launchpad/worker exec vitest run test/external-db.test.ts

# ¿Llega una app a una base de datos de la misma máquina? En un dockerd de Linux (dind), nunca en la VM:
docker run -d --privileged --name lp-dind docker:dind
docker save busybox:1.37 | docker exec -i lp-dind docker load
docker exec -i lp-dind sh < infra/dev/same-vm-db-check.sh
docker rm -f lp-dind
```

## 3d. Repos privados (Fase 5b)

1. En GitHub: _Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new
   token_. **Repository access:** _Only select repositories_ → el repo del proyecto. **Permissions:**
   _Contents: Read-only_ (nada más). Ponle una caducidad.
2. En el panel, en la página del proyecto → **Repositorio privado** → pega el token → **Guardar token**. Desde
   ese momento solo se ve «Token configurado»: no se puede volver a leer, solo reemplazar o quitar.
3. Despliega. El log dice «Clonando … con el token del repo privado». Si falla, el mensaje sugiere revisar el
   acceso del token, la rama y la caducidad.

Prueba con un repo privado real (opcional; no se ejecuta en el CI). Necesita un token fine-grained de solo
lectura en `.env` (nunca en el repo):

```bash
# .env:  LP_TEST_GITHUB_TOKEN=github_pat_...    (y, si no es el de por defecto, LP_TEST_PRIVATE_REPO=owner/repo)
pnpm --filter @launchpad/worker exec vitest run test/private-repo.test.ts
```

Comprueba que sin token el clonado falla, que con token funciona y que el token no queda en `.git/config`.
El repo por defecto es `xavki/launchpad-private-test` (con una rama `main`).

## 3e. Monitorización y alertas (Fase 6)

- **Métricas y logs:** en la página del proyecto → **Monitorización**. Salud, reinicios, CPU y memoria de la
  última hora, última caída (dice si fue por falta de memoria) y **Ver logs en directo**.
- **Alertas a Discord:**
  1. En Discord: _Ajustes del servidor → Integraciones → Webhooks → Nuevo webhook_ → copiar la URL.
  2. En el entorno del **worker** (en desarrollo, `.env`): `DISCORD_WEBHOOK_URL=<la URL>`. Opcional:
     `PANEL_URL=https://launchpad.example.com`, para que cada alerta enlace al panel. Si la URL no es de
     Discord, el worker no arranca, y el error no la muestra.
  3. Reinicia el worker. En el panel → **Alertas**, «Discord: configurado» → **Enviar prueba**.
- Silenciar un proyecto: **Silenciar alertas** en su sección de monitorización.

## 3f. Servicios del servidor (Fase 6b)

- Panel → **Servidor**: estado del host (aproximado), avisos de seguridad y todos los contenedores agrupados.
  Al desplegar una fila se ven sus puertos, redes, montajes (solo el destino) y disco.
- Logs de un contenedor ajeno o de la plataforma: **Activar logs…** → confirmar el aviso. Abajo se ve el
  registro de activaciones. **Desactivar logs** corta el panel al momento y borra lo recogido; el worker deja de seguirlo en su siguiente vuelta (≤ 2 s), y alguna línea de ese margen puede quedar en Redis hasta 10 min (nunca en Postgres).
- Contenedores que se muestran como plataforma: `PLATFORM_CONTAINERS` en el worker (nombres o prefijos con `*`,
  separados por comas; por defecto `launchpad-*`). Solo cambia cómo se agrupan.

## 3g. PostgreSQL gestionado (Fase 7)

- Panel → proyecto → **Base de datos** → «Crear base de datos».
  - Por defecto inyecta `DATABASE_URL`; el nombre se puede cambiar.
  - La URL se ve enmascarada y la contraseña no se muestra nunca. Si hace falta otra, «Rotar contraseña».
- La app recibe la URL en el siguiente deploy o con «Aplicar» en las variables.
- **Copias:** diaria a las 03:00 (Europe/Madrid), «Copia ahora», «Descargar» y «Restaurar» (hay que escribir el
  nombre del proyecto).
- **Copias de proyectos borrados:** en la lista de proyectos, 30 días.
- **Configuración**, en el worker y en la API, la misma en los dos (ver `.env.example`):
  - `BACKUPS_DIR` e `IMPORTS_DIR`;
  - solo en el worker: `DB_SUBNET_POOL` (por defecto `10.203.0.0/16`), `DB_CPUS` (0,5), `DB_MEMORY_MB` (512)
    y `DB_PIDS_LIMIT`;
  - solo en la API: `IMPORT_MAX_MB` (1024).
- **Producción (Fase 8):**
  - volumen `lp-backups`: worker con escritura, API en solo lectura;
  - volumen `lp-imports`: escritura para los dos (el worker borra cada dump al terminar).

### Tipos de BD (Fase 9d)

Al crear la BD se elige su tipo; después no se puede cambiar (para cambiarlo: copia, BD nueva del otro tipo e
importación).

| Tipo                       | Imagen (fijada por digest, índice multi-arch)        | Usuario | Para qué                   |
| -------------------------- | ---------------------------------------------------- | ------- | -------------------------- |
| «PostgreSQL 17» (defecto)  | `postgres:17.12-alpine@sha256:f9cf…`                 | 70      | Lo normal                  |
| «PostgreSQL 17 + pgvector» | `pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513…` | 999     | Búsqueda por vectores o IA |

- Las dos son PostgreSQL **17.12**: las copias, la restauración y la importación funcionan igual.
- pgvector no es una extensión «trusted»: el worker crea `vector` como superusuario al crear la BD (y la
  vuelve a asegurar al reconciliar). La app la usa con `CREATE EXTENSION IF NOT EXISTS vector` (no hace nada si
  ya existe) y no puede borrarla ni modificarla.
- «Actualizar» se queda siempre dentro del tipo. En una BD con pgvector, el worker ejecuta además
  `ALTER EXTENSION vector UPDATE` para llevar la extensión a la versión de la imagen nueva.
- Al restaurar o importar, se omiten los comentarios de las extensiones (`COMMENT ON EXTENSION`): solo puede
  ponerlos el dueño de la extensión y la carga se hace con el rol de la app.
- Un dump que usa `vector` no se puede importar en una BD «PostgreSQL 17»: el error lo explica y dice que se cree
  una «PostgreSQL 17 + pgvector».
- Las BD creadas antes de la 9d quedan como «PostgreSQL 17», con su imagen y su contenedor sin tocar.

### Migrar la BD de app-externa a una gestionada (procedimiento; la prueba real en la VM es de la Fase 8)

1. **Versión de origen:** `docker exec app-externa-db-1 postgres --version`. Debe ser 17 o anterior: la BD gestionada
   es PostgreSQL 17 y un dump de una versión mayor más nueva se rechaza. En local, `app-externa-db-1` es 17.11.
2. En Launchpad, **crear la BD del proyecto sin inyectar** (desmarcar «Inyectar»), porque app-externa aún usa su
   `DATABASE_URL` propia.
3. **Dump en formato custom** desde la BD de origen, sin dueños ni permisos:
   `docker exec app-externa-db-1 sh -c 'pg_dump -Fc --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > app-externa.dump`
4. Panel → Base de datos → **Importar un dump** → elegir `app-externa.dump` → escribir el nombre del proyecto.
   - Reemplaza el contenido, con una copia previa.
   - Un SQL plano con `OWNER TO` falla con instrucciones para regenerarlo.
5. Comprobar el tamaño, las tablas y los datos (el registro de la BD dice «Dump importado (PostgreSQL 17)»).
6. **Borrar** la variable `DATABASE_URL` propia, **activar la inyección** y «Aplicar» (o desplegar).
7. Dejar la BD antigua **parada unos días** antes de borrarla.

### Cambio de versión mayor (manual, no automatizado)

Copia → crear una BD nueva con la versión nueva (cuando Launchpad la traiga) → importar la copia → comprobar →
activar la inyección. La versión menor se actualiza desde el panel con «Actualizar», con copia previa.

### Tests de aislamiento en un dockerd de Linux (dind)

Docker Desktop no aplica el aislamiento entre redes. Para ejecutar `isolation.test.ts` de verdad en local:

```sh
docker run -d --privileged --name lp-dind -e DOCKER_TLS_CERTDIR= \
  -p 127.0.0.1:23750:2375 -p 127.0.0.1:22019:12019 -p 127.0.0.1:28080:18080 docker:dind
export DOCKER_HOST=tcp://127.0.0.1:23750
docker pull busybox:1.37 && docker pull "postgres:17.12-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73"
docker pull "pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd"
cd apps/worker && TEST_PUBLISH_HOST=0.0.0.0 TEST_CADDY_ADMIN_URL=http://127.0.0.1:22019 \
  TEST_CADDY_HTTP_URL=http://127.0.0.1:28080 npx vitest run test/isolation.test.ts
docker rm -f lp-dind   # (sin DOCKER_HOST)
```

El daemon de dind escucha sin TLS, pero solo en `127.0.0.1` de la máquina de desarrollo. Nunca en la VM.

## 3h. Apps completas (Fase 9)

Para apps con Dockerfile multi-stage, migraciones y más memoria (por ejemplo, app-externa). Todo se configura en el
panel, en «Editar proyecto» → «Avanzado».

### Build target

`buildTarget` es la etapa del Dockerfile que se construye (`docker buildx build --target <etapa>`). Si va vacío,
se construye la última etapa, como siempre.

- Solo funciona con un Dockerfile propio.
- La API valida el nombre (`STAGE_NAME_REGEX`, el mismo CHECK en la BD) y el worker lo revalida.
- Antes de construir, el worker comprueba en el Dockerfile clonado que la etapa existe. Si no existe, el deploy
  falla con la lista de etapas disponibles.
- Cada deploy guarda la etapa con la que se construyó su imagen.

### Release command

Es un proceso que se ejecuta **una vez por deploy**, antes de cambiar el tráfico; por ejemplo, las
migraciones.

- **Imagen de release:** con `releaseTarget` (por ejemplo, `migrate`), se construye una segunda imagen del
  mismo commit, `launchpad/<proyecto>:<deploy>-release`, aprovechando la caché de BuildKit. Si va vacío, se usa
  la imagen de la app.
- **Comando:** `releaseCommand` es una lista de argumentos, **sin shell**; en el panel, un argumento por línea.
  Sustituye al CMD de la imagen y respeta su ENTRYPOINT, igual que `docker run <imagen> <args>`. Si va vacío,
  se usa el CMD de la imagen de release.
- **Contenedor temporal `lp-release-<deploy>`:** tiene las mismas garantías que el de la app (sin root, sin
  capacidades, límites, sin puertos), las mismas variables runtime (incluida la URL de la BD gestionada), la
  red del proyecto y la de su BD.
  - Su salida va al log del deploy, con los secretos ocultos.
  - Se borra siempre al terminar.
- **Si sale con un código distinto de 0 o supera `releaseTimeoutSeconds`** (300 por defecto, entre 10 y
  1800): el deploy falla, no se crea la versión nueva y la anterior sigue sirviendo.
- **Ni el rollback ni «Aplicar» lo ejecutan.** El rollback avisa (en su log y en el panel antes de confirmar)
  si después de la versión de destino hubo releases: las migraciones no se deshacen.

Configuración de app-externa con esta fase:

| Proyecto    | Build target | Release target | Release command | RAM    |
| ----------- | ------------ | -------------- | --------------- | ------ |
| app-externa | `runtime`    | `migrate`      | (su CMD)        | 768 MB |

### Límites y estrategia

- **CPU y RAM por proyecto:** entre 0,1 y 4 CPU, y entre 64 y 8192 MB. Si van vacíos, se usan `APP_CPUS` y
  `APP_MEMORY_MB`. El worker los compara además con los topes de la VM, `APP_MAX_CPUS` y `APP_MAX_MEMORY_MB`.
- **Estrategia:**
  - `zero-downtime`, la de siempre: la versión nueva arranca mientras la anterior sirve. Durante unos segundos
    conviven dos versiones contra la misma BD, así que las migraciones deben ser compatibles hacia atrás
    (primero añadir, quitar en un deploy posterior).
  - `recreate`: para la versión anterior antes del release y del arranque de la nueva, con un corte breve. Si
    algo falla antes del cambio de ruta, la anterior vuelve a arrancar.
- **Cuándo se aplican:** al cambiar límites o estrategia, la versión en marcha queda «pendiente de aplicar».
  «Aplicar» vuelve a arrancar la misma imagen con la configuración nueva, sin build ni release.

## 3i. Limpieza de imágenes (Fase 8b)

- Automática: el worker la ejecuta como mucho una vez por hora (la primera, en su primera vuelta de
  reconciliación tras arrancar). Si borra algo, su log dice `limpieza de imágenes: N borradas, M pendientes`.
- Configuración (en el entorno del **worker**, opcional):
  - `IMAGES_KEEP_PER_PROJECT` (por defecto `3`): imágenes de versiones paradas que se conservan por proyecto
    como destinos de rollback. Las de los deploys en curso o en marcha se conservan siempre.
  - `BUILD_CACHE_MAX_AGE_HOURS` (por defecto `0` = desactivada): borra la caché de BuildKit más antigua que
    esas horas. Es común a todo el host: actívala solo si aceptas que afecte a otros builds de la máquina.
- En el panel, una versión cuya imagen se borró muestra «borrada en la limpieza» y ya no tiene botón de
  rollback.
- Comprobar en la VM qué queda (solo lectura):
  `docker image ls --filter label=launchpad.project --format '{{.Repository}}:{{.Tag}} {{.Size}}'`.

## 4. Pasos manuales para la Fase 8 (NO ejecutados)

Nada de esto se ha hecho. Prohibido en la Fase 3: conectarse a la VM, tocar sus servicios, el DNS o
el firewall.

1. **Información de la VM** (solo lectura), para decidir la convivencia en 80/443 con app-externa/servicio-c:
   ```
   sudo ss -ltnp '( sport = :80 or sport = :443 )'
   docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
   systemctl list-units --type=service --state=running | grep -Ei 'nginx|caddy|traefik|apache|haproxy'
   sudo iptables -L INPUT -n --line-numbers
   docker network ls --format '{{.Name}} {{.Driver}}'; docker network inspect $(docker network ls -q) | grep -E '"Subnet"'
   ```
   Comprobar que `10.201.0.0/24` y `10.202.0.0/16` no se solapan con redes existentes (la VCN de
   Oracle suele ser `10.0.0.0/16`).
2. **DNS (Cloudflare):** `A launchpad` y `A *` → IP pública de la VM, **DNS only** (nube gris). Los
   registros ya existentes (servicio-c, app-externa…) tienen prioridad sobre el comodín. Si hay IPv6, también `AAAA`.
   Opcional: `CAA 0 issue "letsencrypt.org"`.
3. **Security List / NSG de Oracle:** TCP 80 y 443 desde `0.0.0.0/0`. Si app-externa ya funciona,
   probablemente ya existen: **comprobar, no duplicar**. Nunca abrir 2019, 4000, 5432 ni 6379.
4. **iptables en la VM:** la imagen Ubuntu de Oracle termina INPUT con un `REJECT`; cualquier `ACCEPT`
   nuevo va **antes**. Las reglas las aplica un script idempotente con su servicio systemd, **no**
   `netfilter-persistent save` (volcaría las reglas de Docker y Tailscale): ver `docs/install.md` §6.
   Reglas para las apps:
   ```
   iptables -I INPUT -i lp-+ -j DROP
   iptables -I INPUT -i ld-+ -j DROP
   iptables -I DOCKER-USER -i lp-+ -d 169.254.0.0/16 -j DROP
   iptables -I DOCKER-USER -i lp-+ -d 10.201.0.0/24 -j DROP
   ```
   y verificarlas con `sudo sh infra/vm/phase8-isolation-check.sh` (probado en un dockerd de Linux:
   sin reglas da 4 fallos, con reglas 13 OK).
5. Decidir la convivencia en 80/443 (aplazada a la Fase 8) y la imagen y red de producción de la API y el worker.
6. **Admin API en producción:** el compose de producción **no** incluye el puente `caddy-admin` ni publica
   el puerto 2019. El worker llega a `10.201.0.2:2019` por la red de control. Comprobarlo en la VM con
   `docker port launchpad-caddy` (solo 80/443) y `ss -ltnp | grep 2019` (nada en el host). En el
   compose de desarrollo, un test verifica en los tres modos TLS que el contenedor de Caddy no publica
   el 2019 y que todo se publica solo en 127.0.0.1.
