# Launchpad

[![CI](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml/badge.svg)](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml)

**Despliega tus propias apps en tu servidor con `git push`.** Un mini-Vercel personal, para un solo administrador.

_Launchpad is a small self-hosted deployment platform: a personal, single-admin take on Vercel. Push to GitHub and
it builds your app with Docker, starts it next to the running version, waits until it answers and only then
switches the traffic over, with HTTPS. The user interface and the documentation are in Spanish._

Haces `git push`. Launchpad clona el repositorio, construye la imagen, arranca la versión nueva junto a la anterior
y comprueba que responde. Solo entonces le pasa el tráfico, en `https://<nombre>.tu-dominio`. Si algo falla, sigue
sirviendo la versión que ya funcionaba.

**Estado: terminado, en mantenimiento.** La 1.0.0 tiene todo lo que iba a tener. A partir de aquí solo hay
correcciones de errores y de seguridad.

![Lista de proyectos en el panel](docs/img/projects.jpg)

![Log en directo de un deploy](docs/img/deploy-logs.jpg)

![Monitorización de una app: estado, CPU, memoria y logs](docs/img/monitoring.jpg)

## Para quién es, y para quién no

**Encaja** si tienes un servidor Linux con Docker y un dominio en Cloudflare, y quieres publicar en él **tus
propios repositorios de GitHub** sin depender de una plataforma externa.

**No encaja** si necesitas:

- varios usuarios o equipos;
- ejecutar código que no es tuyo: un build no está aislado del servidor;
- más de un servidor;
- apps de varios contenedores (Docker Compose) o que guarden ficheros en disco.

## Qué hace

| Función                   | Detalle                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Deploys**               | Con cada push a la rama elegida, o con un botón. Usa tu `Dockerfile`; sin él, detecta Node y webs estáticas            |
| **Cambio sin caída**      | La versión nueva recibe tráfico solo cuando responde. Hay una estrategia con corte para apps que no admiten dos copias |
| **Rollback**              | Volver a una versión anterior con un clic, sin construirla otra vez                                                    |
| **HTTPS**                 | Un certificado comodín que se renueva solo. Publicar una app nueva no pide otro                                        |
| **Variables y secretos**  | Cifrados con AES-256-GCM. También el token para repositorios privados                                                  |
| **PostgreSQL**            | Uno por proyecto con un clic, con `pgvector` si lo quieres. Copia diaria, descarga, restauración e importación         |
| **Migraciones**           | Un comando que se ejecuta antes de cada versión. Si falla, no se despliega                                             |
| **Logs y monitorización** | Logs del build y de la app en directo. CPU, memoria y estado de cada app y del servidor                                |
| **Alertas a Discord**     | Deploy fallido, app caída, reinicios repetidos, base de datos caída o copia fallida                                    |
| **Rutas externas**        | Publicar con el mismo HTTPS un servicio del servidor que no despliega Launchpad                                        |

## Cómo está hecho

```mermaid
flowchart LR
  user(["Navegador"]) -->|"443"| caddy["Caddy<br/>HTTPS y rutas"]
  github(["GitHub"]) -->|"webhook firmado"| caddy
  caddy --> panel["Panel y API"]
  caddy --> app["Tus apps<br/>una red para cada una"]
  panel --> pg[("PostgreSQL")]
  panel -->|"encola"| redis[("Redis")]
  redis --> worker["Worker"]
  worker --> pg
  worker -->|"construye y arranca"| docker["Docker"]
  worker -->|"cambia las rutas"| caddy
  docker --> app
```

- **Lo que está expuesto a Internet no controla Docker.** La API apunta en PostgreSQL lo que hay que hacer y lo
  encola. Solo el worker, que no publica ningún puerto, tiene acceso a Docker y a las rutas.
- **Se recupera de una caída a mitad de un deploy.** Al volver compara lo que dice PostgreSQL con lo que hay en
  Docker y en Caddy. Un test lo mata con `kill -9` en cuatro momentos distintos
  ([crash.test.ts](apps/worker/test/crash.test.ts)).
- **«Sin caída» se prueba con tráfico.** Un test hace peticiones sin parar durante el cambio de versión y exige que
  no falle ninguna ([runtime.test.ts](apps/worker/test/runtime.test.ts)).
- **Las apps van sin privilegios.** Sin root, sin capacidades y cada una en su red. Los tests lo comprueban
  ejecutando comandos dentro de una app desplegada ([isolation.test.ts](apps/worker/test/isolation.test.ts)).
- **Los tests de integración usan los servicios de verdad:** PostgreSQL, Redis, Docker y Caddy, en x64 y en ARM64.
  El CI también instala la plataforma entera desde cero y la usa ([instalacion.mjs](e2e/instalacion.mjs)).

TypeScript estricto en todo: Fastify, BullMQ y Drizzle en el servidor; React, Vite, Tailwind y shadcn/ui en el
panel. El porqué de cada decisión, y lo que cuesta, está en [docs/architecture.md](docs/architecture.md).

## Por qué no Coolify, Dokploy o CapRover

**Para casi todo el mundo son mejor opción.** Los tres admiten más de un servidor y varios tipos de base de datos,
y tienen una comunidad detrás. Coolify y Dokploy tienen además equipos, segundo factor, Docker Compose y copias en
almacenamiento externo. Launchpad no tiene nada de eso.

Launchpad es más pequeño y parte de otras decisiones (comparado en diciembre de 2026):

- **El panel no controla Docker.** En [Dokploy](https://dokploy.com/install.sh) y
  [CapRover](https://caprover.com/docs/installation/manual) monta su socket, y en
  [Coolify](https://coolify.io/docs/core/security-model) guarda las claves SSH de los servidores.
- **Cada app tiene su propia red desde el principio.** En los tres comparten una por defecto
  ([Coolify](https://coolify.io/docs/core/networking-in-coolify), salvo con Compose;
  [Dokploy](https://dokploy.com/blog/v0-30-0-networks-management-dns-and-vault-providers-concurrent-builds-and-env-encryption),
  que permite cambiarla; y [CapRover](https://caprover.com/docs/applications)).
- **El cambio sin caída no hay que configurarlo**, y siempre que se puede comprueba que la app responde. En
  [Dokploy](https://docs.dokploy.com/docs/core/applications/zero-downtime) hay que prepararlo, y
  [Coolify](https://coolify.io/docs/applications/deployments/rolling-updates) da por bueno un contenedor sin
  healthcheck en cuanto arranca. [CapRover](https://caprover.com/docs/scaling) también cambia sin corte por
  defecto, salvo en apps con datos.

## Probarlo en local

En una máquina Linux con Docker 28 o posterior y el puerto 80 libre, sin dominio y sin HTTPS. La primera vez
construye las imágenes, y eso tarda unos minutos. Con Docker Desktop (Windows o macOS) no está probado.

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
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

alias lp='docker compose -f docker-compose.prod.yml'
lp build
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
lp run --rm api node dist/scripts/create-admin.mjs    # pregunta usuario y contraseña
lp up -d --wait
```

En esa misma máquina, abre `http://launchpad.localhost` con Chrome, Edge o Firefox, crea un proyecto con un
repositorio público y pulsa «Desplegar». Los webhooks no funcionan así, porque GitHub no llega a tu equipo. Cómo
quitarlo todo está en [docs/install.md](docs/install.md).

## Instalarlo en un servidor

Necesitas:

- Linux en x64 o ARM64, con Docker 28 o posterior y Docker Compose 2.33.1 o posterior;
- un dominio gestionado en Cloudflare;
- el puerto 443 libre y accesible desde Internet.

En resumen: apuntas `*.tu-dominio` al servidor, rellenas un `.env` con 6 valores, construyes, creas el
administrador, arrancas y pones las reglas del cortafuegos. La guía paso a paso es
[docs/install.md](docs/install.md).

El CI prueba la instalación completa sin HTTPS. Con HTTPS y un dominio público lo usa su autor en su servidor; **en
otro servidor no se ha probado**.

## Seguridad, en breve

- Solo Caddy publica un puerto. PostgreSQL, Redis, Docker y la configuración de Caddy no son accesibles desde
  fuera.
- Los webhooks llevan firma obligatoria. La contraseña se guarda con argon2id, y la sesión va en una cookie que
  JavaScript no puede leer.
- Una app no llega a las demás ni a los datos de Launchpad. Tampoco a los servicios del servidor, **si pones las
  reglas del cortafuegos** de la guía.
- Los secretos se ocultan en los logs, con excepciones: los de menos de 6 caracteres y los que la app transforme.
- **Un build sí puede llegar a servicios del servidor.** Construye solo código en el que confíes.
- Quien controle el worker controla el servidor, porque tiene el socket de Docker.

Launchpad no ha pasado una revisión de seguridad externa. El modelo de amenaza, cada medida y lo que no protege
están en [docs/security.md](docs/security.md). Para avisar de una vulnerabilidad: [SECURITY.md](SECURITY.md).

## Limitaciones conocidas

- **Un servidor, un administrador y sin segundo factor.** Si quieres más protección, deja el panel detrás de una
  VPN.
- **Solo GitHub, Cloudflare, PostgreSQL y Discord.**
- **Un contenedor por app y sin volúmenes.** Lo que la app guarde en disco se pierde en cada deploy.
- **Las imágenes que corren como root se rechazan.** Tu `Dockerfile` necesita un `USER`.
- **Python y otros lenguajes necesitan `Dockerfile`.** Solo hay plantilla para Node y webs estáticas.
- **Un deploy a la vez en todo el servidor**, y uno en marcha no se puede cancelar.
- **Los WebSockets y las conexiones largas se cortan** cuando cambia de versión cualquier app.
- **El rollback no deshace migraciones** ni cambia los datos.
- **Las copias de las bases de datos se quedan en el mismo disco y sin cifrar.** Sacarlas del servidor es cosa
  tuya: [docs/backups.md](docs/backups.md) explica cómo.
- **Si el token de Cloudflare caduca, el certificado no se renueva y nada avisa.** El panel y las apps dejarían de
  funcionar al vencer.

## Documentación

| Documento                                          | Para qué                                                   |
| -------------------------------------------------- | ---------------------------------------------------------- |
| [docs/install.md](docs/install.md)                 | Instalar en un servidor, probar en local y desinstalar     |
| [docs/configuration.md](docs/configuration.md)     | Todas las variables de configuración                       |
| [docs/usage.md](docs/usage.md)                     | Uso diario: proyectos, deploys, webhooks, bases de datos   |
| [docs/update.md](docs/update.md)                   | Actualizar y volver a la versión anterior                  |
| [docs/backups.md](docs/backups.md)                 | Qué se copia, cómo sacarlo del servidor y cómo recuperarlo |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Problemas frecuentes y su solución                         |
| [docs/architecture.md](docs/architecture.md)       | Cómo funciona por dentro y por qué                         |
| [docs/security.md](docs/security.md)               | Modelo de amenaza, medidas y límites                       |
| [docs/development.md](docs/development.md)         | Entorno de desarrollo y tests                              |
| [CHANGELOG.md](CHANGELOG.md)                       | Cambios de cada versión                                    |
| [CONTRIBUTING.md](CONTRIBUTING.md)                 | Qué contribuciones encajan                                 |

## Licencia

[MIT](LICENSE). Incluye componentes de terceros con sus propias licencias:
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
