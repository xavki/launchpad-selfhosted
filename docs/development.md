# Desarrollo

Cómo ejecutar Launchpad en tu ordenador para cambiarlo. Para usarlo, ve a [Instalar](install.md). Las normas para enviar un
cambio están en [CONTRIBUTING.md](../CONTRIBUTING.md), y cómo está hecho por dentro, en [Arquitectura](architecture.md).

## Entorno local

Hace falta Node 24, pnpm 10 (`corepack enable`), Git y Docker con Compose y Buildx. Sirve Docker Desktop. No puede haber en
la misma máquina un Launchpad instalado: usan los mismos nombres de contenedor y de red.

```bash
git clone https://github.com/xavki/launchpad-selfhosted.git
cd launchpad-selfhosted
pnpm install
cp .env.example .env
pnpm db:up          # Postgres, Redis y Caddy, solo en 127.0.0.1; la primera vez construye Caddy y tarda
pnpm db:migrate
pnpm --filter @launchpad/api admin:create
pnpm dev            # API en :4000, panel en :5173 y worker, con recarga al guardar
```

Abre `http://localhost:5173` y entra. Crea un proyecto y despliégalo: la app sale en `http://<subdominio>.localhost:8080`, con
Chrome, Edge o Firefox.

Para guardar variables, tokens o webhooks, y para crear bases de datos, pon una `MASTER_KEY` en el `.env`
(`openssl rand -base64 32`) y reinicia `pnpm dev`.

| Orden            | Qué hace                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`      | ESLint y comprobación del formato. `pnpm format` lo arregla.                                                                 |
| `pnpm typecheck` | TypeScript, en todos los paquetes.                                                                                           |
| `pnpm build`     | Compila todo.                                                                                                                |
| `pnpm db:down`   | Para Postgres, Redis y Caddy sin borrar sus datos. Con `docker compose -f docker-compose.dev.yml down -v` se borran también. |

### El panel a través de Caddy

Como en producción, con el panel y las apps detrás del mismo Caddy. En el `.env`, cambia esta línea, reinicia `pnpm dev` y abre
`http://launchpad.localhost:8080`:

```dotenv
WEB_ORIGIN=http://launchpad.localhost:8080
```

### Un webhook sin GitHub

GitHub no llega a tu ordenador. Este script firma y envía una entrega como las suyas. El secreto y el id están en el proyecto,
en _Webhook de GitHub_ (el id es el final de la _Payload URL_):

```bash
LP_WEBHOOK_SECRET=<secreto> pnpm --filter @launchpad/api webhook:send -- \
  --url http://127.0.0.1:4000/api/webhooks/github/<id> --repo usuario/repo --ref refs/heads/main
```

Con `--event ping` envía un ping. Con `--delivery <guid>` repite una entrega.

### Problema conocido de Docker Desktop

Si se reinicia el contenedor de Caddy, el puerto 8080 puede dejar de contestar aunque Caddy funcione. Se arregla recreándolo. El
worker, si está en marcha, le devuelve las rutas en medio minuto:

```bash
docker compose -f docker-compose.dev.yml up -d --force-recreate caddy caddy-admin
```

## Estructura del repositorio

```text
apps/api          API (Fastify): sesión, proyectos, webhooks. Valida, guarda y encola trabajos
apps/worker       Worker: construye, arranca, cambia rutas, copias y alertas. El único que habla con Docker y con Caddy
apps/web          Panel (React y Vite)
packages/shared   Reglas, tipos y validación (Zod) comunes a los tres; cifrado
packages/db       Esquema (Drizzle), migraciones y cliente de PostgreSQL
infra/caddy       Imagen de Caddy y plantillas de su configuración
infra/host        Firewall y comprobación de aislamiento de un servidor
infra/dev         Ayudas para el entorno local
e2e               Prueba de una instalación completa
```

- Las plantillas `infra/caddy/templates/*.json` se generan: cambia `infra/caddy/generate-templates.mjs` y ejecuta
  `node infra/caddy/generate-templates.mjs`.
- Si añades una variable de entorno, va en el `env.ts` de la API o del worker, en
  [`.env.example`](../.env.example) y en [Configuración](configuration.md).

## Tests

> **Los tests del worker usan el Docker de tu máquina de verdad:** construyen imágenes y crean y borran contenedores, redes y
> volúmenes. Solo tocan los suyos, pero no los lances en un servidor con Launchpad. Para antes `pnpm dev`: su limpieza
> automática borraría las imágenes de los tests.
>
> Los de la API y el worker **vacían** la base de datos `launchpad_test` y la base 1 de Redis en cada test.

| Qué prueba                  | Orden                                   | Qué necesita                                                        |
| --------------------------- | --------------------------------------- | ------------------------------------------------------------------- |
| Todo, menos las dos últimas | `pnpm test`                             | `pnpm db:up` y Docker. La primera vez descarga las imágenes base.   |
| Reglas y cifrado            | `pnpm --filter @launchpad/shared test`  | Nada.                                                               |
| API                         | `pnpm --filter @launchpad/api test`     | Postgres y Redis.                                                   |
| Worker                      | `pnpm --filter @launchpad/worker test`  | Postgres, Redis y Docker. Son los más lentos: despliegan de verdad. |
| Panel, en un navegador      | `pnpm --filter @launchpad/web test:e2e` | Google Chrome. La API está simulada.                                |
| Una instalación entera      | `pnpm test:instalacion`                 | Una máquina de pruebas con Docker, Internet y el puerto 80 libre.   |

Un solo fichero: `pnpm --filter @launchpad/worker exec vitest run test/crash.test.ts`.

Las direcciones de prueba (`DATABASE_URL_TEST` y `REDIS_URL_TEST`) salen del `.env` de la raíz. La estructura de la base de datos
de pruebas se actualiza sola.

**`pnpm test:instalacion`** sigue los pasos de [install.md](install.md) con el compose de producción: instala, despliega dos apps,
crea una base de datos, la copia y la restaura, envía un push firmado, vuelve atrás, mata el worker a medio despliegue y lo borra
todo. Se niega a empezar si hay un `.env` o un Launchpad en la máquina, así que ejecútala en un clon aparte. Con `--conservar` deja
la instalación en marcha.

El CI ejecuta todo esto en cada pull request y en cada push a `main`, en x86_64 y en ARM64 (las del panel, solo en x86_64).

### Tests que no se ejecutan solos

**Aislamiento entre redes.** Docker Desktop no lo aplica, y esos tests se saltan. Para ejecutarlos en Windows o macOS, usa un Docker
de Linux dentro de un contenedor:

```bash
docker run -d --privileged --name lp-dind -e DOCKER_TLS_CERTDIR= \
  -p 127.0.0.1:23750:2375 -p 127.0.0.1:22019:12019 -p 127.0.0.1:28080:18080 docker:dind
export DOCKER_HOST=tcp://127.0.0.1:23750
until docker info >/dev/null 2>&1; do sleep 1; done
docker pull busybox:1.37
grep -ohE "(postgres|pgvector/pgvector):[^']+@sha256:[a-f0-9]{64}" packages/shared/src/managed-db.ts \
  | sort -u | xargs -n1 docker pull
TEST_PUBLISH_HOST=0.0.0.0 TEST_CADDY_ADMIN_URL=http://127.0.0.1:22019 TEST_CADDY_HTTP_URL=http://127.0.0.1:28080 \
  pnpm --filter @launchpad/worker exec vitest run test/isolation.test.ts
unset DOCKER_HOST
docker rm -f -v lp-dind
```

Ese Docker escucha sin contraseña: solo en `127.0.0.1` y solo mientras dure la prueba. Del mismo modo se ejecuta
`infra/dev/same-vm-db-check.sh`, que enseña a qué bases de datos del propio servidor llega una app, con y sin las reglas del
firewall; las órdenes están al principio del fichero.

**Un repositorio privado real.** Con un token de solo lectura en el `.env` (`LP_TEST_GITHUB_TOKEN`) y el repo en
`LP_TEST_PRIVATE_REPO=usuario/repo`:

```bash
pnpm --filter @launchpad/worker exec vitest run test/private-repo.test.ts
```

**Una base de datos externa**, por Internet:

```bash
LP_TEST_EXTERNAL_DATABASE_URL='postgres://usuario:clave@host:5432/bd' \
  pnpm --filter @launchpad/worker exec vitest run test/external-db.test.ts
```

### Un certificado de pruebas desde tu ordenador

Para probar cambios en el HTTPS sin servidor. Hace falta un dominio en Cloudflare y su [token](install.md#2-dns-y-token-de-cloudflare);
no cambia tus registros: Caddy crea uno temporal y lo borra.

1. En el `.env`:

   ```dotenv
   LP_TLS_MODE=staging
   LP_BASE_DOMAIN=example.com
   LP_ACME_EMAIL=tu-correo@example.com
   CLOUDFLARE_API_TOKEN=<el token>
   ```

2. Recrea Caddy y espera a `certificate obtained successfully`:

   ```bash
   docker compose -f docker-compose.dev.yml up -d --build --force-recreate caddy caddy-admin
   docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
   ```

3. Compruébalo. Deberías ver `*.example.com` y un emisor con `(STAGING)`:

   ```bash
   echo | openssl s_client -connect 127.0.0.1:8443 -servername prueba.example.com 2>/dev/null \
     | openssl x509 -noout -subject -issuer
   ```

Para volver, quita esas líneas y recrea Caddy otra vez. Al repetir la prueba, Let's Encrypt puede reutilizar la autorización anterior
y emitir sin crear el registro.

## Añadir una migración

1. Cambia `packages/db/src/schema.ts`.
2. Genera el SQL, con un nombre que diga qué hace:

   ```bash
   pnpm db:generate --name limite_de_disco
   ```

   Crea `packages/db/drizzle/NNNN_limite_de_disco.sql` y actualiza la carpeta `meta`. Sube los dos.

3. **Lee el SQL.** Drizzle no sabe si una columna nueva obligatoria necesita un valor para las filas que ya existen.
4. Aplícala con `pnpm db:migrate`. Deberías ver `Migraciones aplicadas`.
5. Pasa los tests: la aplican también a su base de datos.

Reglas:

- **No cambies una migración publicada.** Haz otra: en las instalaciones que ya la tienen, no se vuelve a ejecutar.
- **La versión anterior tiene que funcionar con el esquema nuevo.** De eso depende poder
  [volver atrás](update.md#5-volver-a-la-versión-anterior) sin restaurar la base de datos. Añade primero; borra o renombra en una
  versión posterior. Si no hay más remedio, dilo en el [CHANGELOG](../CHANGELOG.md).
- **Un secreto nuevo** va cifrado, en una columna acabada en `_enc`, y se añade a la lista de `apps/api/src/key-rotation.ts`. Un test
  falla si se te olvida.
