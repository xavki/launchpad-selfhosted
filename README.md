# Launchpad

> Plataforma self-hosted para desplegar tus propias aplicaciones en tu servidor con `git push`: un
> mini-Vercel personal, para un solo administrador.

[![CI](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml/badge.svg)](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml)
[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)

Das de alta un repositorio de GitHub y Launchpad lo clona, detecta cómo construirlo (o usa su Dockerfile),
construye la imagen con BuildKit, la arranca en una red Docker aislada con límites de CPU/RAM y healthcheck, y la
publica en `https://<subdominio>.<tu-dominio>` con un certificado comodín. Cambia de versión sin caída, guarda el
historial, permite volver atrás con un clic, cifra las variables de entorno, monitoriza los contenedores, avisa
por Discord y crea bases de datos PostgreSQL por proyecto.

**Para quién.** Una persona que quiere desplegar **sus propios repos de confianza** en un servidor Linux propio, con
Docker y un dominio en Cloudflare, sin depender de una plataforma externa. **No** es un SaaS multiusuario ni sirve
para ejecutar código de terceros: hay un solo administrador y el aislamiento es el de Docker.

**Cómo funciona.** La API guarda el estado en PostgreSQL y encola trabajos; un único worker clona, construye,
arranca y registra cada versión en Caddy, que sirve todo por HTTPS.

**[Instalación](docs/install.md)** · **[Arquitectura](docs/architecture.md)** · **[Seguridad](docs/security.md)** ·
**[Limitaciones](#limitaciones-conocidas)** · **[Licencia](LICENSE)**

## Capturas

Tomadas del panel en producción (diciembre de 2026).

![Lista de proyectos (dos proyectos con repos privados, pixelados)](docs/img/projects.jpg)

![Deploy lanzado por un push a GitHub: log del build y cambio de versión sin corte](docs/img/deploy-logs.jpg)

![Monitorización: salud, reinicios, CPU, RAM y logs de la app en vivo](docs/img/monitoring.jpg)

## Funcionalidades

| Área               | Detalle                                                                                                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Build**          | Clon superficial en un directorio temporal aislado. Usa el `Dockerfile` del repo o genera uno (Node / sitio estático) **fuera** del clon y lo pasa con `-f`. `docker buildx build` (BuildKit) sin shell. Imagen `launchpad/<projectId>:<deployId>`. Etapa (`--target`) y release command (migraciones) opcionales. |
| **Ejecución**      | Un contenedor por versión en la red bridge del proyecto: sin capacidades, `no-new-privileges`, usuario sin privilegios, límites de CPU/RAM/PIDs, política de reinicio y healthcheck.                                                                                                                               |
| **Routing**        | Caddy con certificado comodín `*.<dominio>` por DNS-01 (Cloudflare). El worker registra las rutas por la Admin API, que solo escucha en una red de control interna.                                                                                                                                                |
| **Sin caída**      | Arranca la versión nueva, espera a su healthcheck, cambia la ruta en Caddy y para la vieja tras un tiempo de drenaje. Estrategia «recrear» opcional para apps que no admiten dos instancias.                                                                                                                       |
| **Webhooks**       | GitHub con firma HMAC SHA-256 verificada (secreto por proyecto cifrado). Construye el HEAD de la rama, nunca el SHA del payload. Los pushes que llegan durante un build se agrupan en uno.                                                                                                                         |
| **Historial**      | Estados `queued → building → starting → running / failed / stopped`, logs del build guardados y en tiempo real (SSE sobre Redis Streams), rollback con un clic (pausa el deploy automático).                                                                                                                       |
| **Secretos**       | Variables de entorno por proyecto (runtime y build) cifradas con AES-256-GCM; nunca aparecen en logs (ocultador en todos los logs). Repos privados con token por proyecto, también cifrado.                                                                                                                        |
| **Monitorización** | Estado, CPU y RAM por contenedor, logs de la app en vivo, servicios del servidor (CPU, RAM y disco reales) y alertas a Discord: deploy fallido, contenedor caído, reinicios repetidos, BD caída, copia fallida.                                                                                                    |
| **BD gestionadas** | Un PostgreSQL por proyecto con un clic (o PostgreSQL + pgvector), en su propia red interna, con `DATABASE_URL` inyectada, copias diarias con retención, importación de dumps y restauración.                                                                                                                       |
| **Limpieza**       | Borra cada hora las imágenes que ya no sirven y conserva las N últimas versiones por proyecto como destinos de rollback.                                                                                                                                                                                           |

## Arquitectura

```mermaid
flowchart LR
  internet((Internet)) -->|443| caddy[Caddy<br/>HTTPS comodín]
  github[GitHub] -->|webhook HMAC| caddy
  caddy -->|launchpad.dominio| web[Panel React] & api[API Fastify]
  caddy -->|sub.dominio| app[lp-app-*<br/>red del proyecto]
  api -->|encola| redis[(Redis<br/>BullMQ + Streams)]
  api --> pg[(PostgreSQL<br/>fuente de verdad)]
  redis --> worker[Worker<br/>único escritor]
  worker --> pg
  worker -->|docker.sock| docker[Docker Engine]
  worker -->|Admin API<br/>red de control| caddy
  docker --> app
  app -.->|red interna| appdb[(BD gestionada)]
```

Decisiones clave (detalle en [docs/architecture.md](docs/architecture.md)):

- **La API nunca toca Docker ni Caddy.** Solo escribe en Postgres y encola. El **worker** es el único proceso con el
  socket de Docker y la Admin API de Caddy, con **una sola cola de concurrencia 1**: nunca hay dos operaciones a la
  vez sobre los contenedores o las rutas.
- **Postgres es la fuente de verdad.** El worker reconcilia periódicamente Docker y Caddy con la BD (Caddy guarda las
  rutas en memoria y puede reiniciarse) y se recupera de caídas a mitad de un cambio de versión (probado con
  `kill -9`).
- **Redes separadas.** Cada app vive en su propia red bridge. Ninguna ve el Postgres ni el Redis de Launchpad, ni la
  Admin API de Caddy, ni a otras apps; unas reglas de iptables cierran el acceso al propio servidor.
- **BuildKit por CLI y dockerode para lo demás.** El builder clásico de `dockerode.buildImage()` está obsoleto y no
  admite la sintaxis de BuildKit.

## Stack

- **Monorepo pnpm:** `apps/api` (Node 24 + TypeScript estricto + Fastify), `apps/worker` (BullMQ), `apps/web`
  (React 19 + Vite + Tailwind + shadcn/ui + TanStack Query), `packages/shared` (tipos y esquemas Zod compartidos) y
  `packages/db` (schema Drizzle, migraciones SQL versionadas y migrador).
- **PostgreSQL 17** + Drizzle ORM · **Redis 7** (BullMQ y Redis Streams) · **Docker Engine** (BuildKit) · **Caddy 2**
  con el módulo DNS de Cloudflare.
- **Tests:** Vitest. Los de integración usan Postgres, Redis, Docker y Caddy **reales** (no mocks). Las reglas
  críticas se validan además con pruebas de mutación.
- **CI:** GitHub Actions con matriz **x64 + ARM64**: lint, typecheck, tests, build e imágenes de producción.

## Seguridad

Resumen; el detalle, con las pruebas de cada medida y sus límites, está en [docs/security.md](docs/security.md).

- Administrador único: argon2id, sesión en cookie `__Host-` `HttpOnly; Secure; SameSite=Strict` (en la BD solo el
  hash del token), CSRF por `Origin`/`Sec-Fetch-Site`, helmet y rate limiting en login y webhooks.
- Validación con Zod en todos los endpoints y CHECKs equivalentes en Postgres. Nombres, subdominios, ramas y rutas
  validados contra inyección y path traversal.
- `git` y `docker` se lanzan con `spawn` sin shell y con un entorno mínimo: nunca reciben la `MASTER_KEY` ni la URL
  de la BD.
- Secretos solo por variables de entorno; los de los proyectos, cifrados en la BD con AES-256-GCM (con rotación de
  la clave maestra).
- PostgreSQL, Redis, el socket de Docker y la Admin API de Caddy nunca se exponen públicamente.

## Instalación

- **En tu servidor:** [docs/install.md](docs/install.md). Requisitos (Linux x86_64 o arm64, Docker Engine 28+ con
  Compose y Buildx, un dominio en Cloudflare), `.env` y secretos, DNS, firewall, HTTPS (staging y luego producción),
  administrador, primer despliegue, webhook, Discord, copias, actualización y recuperación. Incluye una prueba local
  sin dominio, en HTTP.
- **Desarrollo:**

  ```bash
  pnpm install
  cp .env.example .env                        # valores de desarrollo (todos documentados)
  pnpm db:up                                  # Postgres + Redis en 127.0.0.1
  pnpm db:migrate
  pnpm --filter @launchpad/api admin:create   # crea el administrador
  pnpm dev                                    # API en :4000 y panel en http://localhost:5173
  ```

  Comprobaciones (las mismas que el CI): `pnpm lint && pnpm typecheck && pnpm test && pnpm build`. Los tests de
  integración necesitan Docker.

## Qué se ha probado y qué no

**Probado:**

- **En producción**, en la VM ARM64 (Ubuntu) del autor: certificado comodín de Let's Encrypt (primero staging,
  después producción), despliegues de varias apps, deploy automático por un push real a GitHub (entrega `202`, deploy
  en marcha en 11 s sin corte), alertas recibidas en Discord, reinicio completo de la VM (Launchpad, las apps y las
  reglas de iptables volvieron solas) y actualización con migraciones.
- **En el CI**, en x64 y ARM64: la suite completa con Postgres, Redis, Docker y Caddy reales (incluidas BD
  gestionadas, rollback, recuperación tras `kill -9` y aislamiento de redes) y las imágenes de producción.
- **Desde cero**, siguiendo [la guía](docs/install.md) en un Docker limpio y aislado, en modo local (HTTP): build,
  migraciones, firewall, administrador, login, primer despliegue, routing, logs en directo, comprobación de
  aislamiento (21/21), copia y recuperación, y reinicio.

**Sin verificar todavía:** la guía completa en un servidor distinto del del autor con HTTPS público (DNS de
Cloudflare, staging y producción), el webhook y Discord siguiendo la guía en ese servidor, el servicio systemd del
script de firewall genérico (`infra/host/launchpad-iptables.sh`; la VM del autor usa una versión anterior) y el modo
interactivo de creación del administrador. No hay tests e2e del panel.

## Limitaciones conocidas

Varias son decisiones conscientes para un proyecto de uso personal.

- **Un solo worker y una sola API.** El cerrojo de la reconciliación y el rate limit viven en memoria. Con más
  instancias harían falta un cerrojo distribuido y el rate limit en Redis.
- **Sin caída, pero no absoluto.** Recargar Caddy cierra los WebSockets abiertos y parar la versión vieja corta sus
  conexiones largas (SSE, descargas) tras el drenaje.
- **Aislamiento de Docker, no de VM.** Sin `userns-remap` ni gVisor: un escape del contenedor sería grave, y el worker
  tiene el socket de Docker. Por eso solo se despliegan repos del administrador. El contenido de las imágenes no se
  escanea.
- **HTTPS solo con Cloudflare** como DNS (DNS-01 para el comodín). Una instalación por servidor, con nombres y rangos
  de red fijos.
- **El rollback no deshace migraciones.** El panel avisa si después de la versión de destino se ejecutó algún release
  command.
- **No se puede cancelar un deploy en curso.** Solo esperar a que termine o al timeout del build.
- **Copias de las BD en el mismo disco.** Hay que sacarlas del servidor a mano.
- **Repos privados solo de GitHub por HTTPS** con un token por proyecto. Python no tiene plantilla propia (se
  despliega con su Dockerfile).
- **Sin tests e2e del panel** (Playwright): los flujos del navegador se han probado a mano.

## Documentación

- [docs/install.md](docs/install.md): instalación en tu servidor, con lo verificado y lo pendiente.
- [docs/architecture.md](docs/architecture.md): piezas, estados de un deploy, cambio sin caída, recuperación,
  webhooks, rollback, redes, BD gestionadas y limpieza.
- [docs/security.md](docs/security.md): modelo de amenaza y cada medida con su prueba (y sus límites).
- [docs/deploy.md](docs/deploy.md): pruebas manuales por funcionalidad y configuración de cada una.

El proyecto se desarrolló por fases en un repositorio privado; este repositorio publica su estado final en un
commit inicial.

## Licencia

[MIT](LICENSE) © 2026 Xavi Martinez, para el código de este repositorio. Incluye componentes de shadcn/ui (MIT) y un
icono de Lucide (ISC). Las dependencias npm y las imágenes de contenedor que se descargan al instalar tienen su propia
licencia: ver [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
