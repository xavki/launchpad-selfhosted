# Configuración

Todo se configura en un fichero, `/opt/launchpad/.env`. **En una instalación normal bastan seis valores**
([obligatorias](#obligatorias)); el resto tiene un valor por defecto razonable.

Para cambiar algo, edita el `.env` y aplica:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
nano .env
lp up -d        # recrea solo los contenedores afectados
lp ps
```

Deberías verlos todos en marcha. Si uno se reinicia sin parar, mira [Si algo no arranca](#si-algo-no-arranca). Al recrear el
worker se espera hasta 2 minutos a que acabe lo que esté haciendo; hazlo sin despliegues en curso.

> No muestres el `.env` en pantalla. `docker compose config` y `docker inspect` también enseñan sus valores.

## Obligatorias

| Variable               | Qué es                                                                                                              | Quién la recibe                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `LP_BASE_DOMAIN`       | Tu dominio. El panel vive en `launchpad.<dominio>` y cada app en `<subdominio>.<dominio>`.                          | Caddy; API y worker, ya deducida |
| `LP_TLS_MODE`          | `staging`: certificado de pruebas. `production`: el real, y lo que se usa si falta. `local`: HTTP, sin certificado. | Caddy                            |
| `LP_ACME_EMAIL`        | Correo de la cuenta de Let's Encrypt. No hace falta en modo `local`.                                                | Caddy                            |
| `CLOUDFLARE_API_TOKEN` | Token con un único permiso, editar el DNS de tu zona. No hace falta en modo `local`.                                | Solo Caddy                       |
| `POSTGRES_PASSWORD`    | Contraseña de la base de datos de Launchpad. Solo letras y números, porque va dentro de una URL.                    | Postgres, API y worker           |
| `MASTER_KEY`           | Clave que cifra los secretos guardados: 32 bytes en base64 (`openssl rand -base64 32`).                             | API y worker                     |

- **`LP_BASE_DOMAIN`**. Cambiarlo mueve el panel y todas las apps. El dominio nuevo necesita sus registros DNS y un token
  que lo cubra, y tendrás que corregir la _Payload URL_ de cada webhook en GitHub.
- **`POSTGRES_PASSWORD`** solo se usa la primera vez, al crear la base de datos. Cambiarla después en el `.env` deja a
  Launchpad sin acceso. Para cambiarla de verdad: `lp exec postgres psql -U launchpad -d launchpad`, dentro escribe
  `\password` y pon la nueva; después, la misma en el `.env` y `lp up -d`.
- **`MASTER_KEY`**. Sin ella Launchpad arranca, pero no puedes guardar variables, tokens ni webhooks, ni crear bases de
  datos. No la cambies a mano: usa [Cambiar la MASTER_KEY](#cambiar-la-master_key).

## Las que se deducen solas

`docker-compose.prod.yml` las calcula a partir de las anteriores. No hace falta escribirlas; si están en el `.env`, mandan.

| Variable          | Valor que se deduce                                         | Quién la usa | Cuándo escribirla                          |
| ----------------- | ----------------------------------------------------------- | ------------ | ------------------------------------------ |
| `WEB_ORIGIN`      | `https://launchpad.<dominio>`                               | API          | Con un puerto distinto del 443, o en local |
| `PUBLIC_BASE_URL` | `https://<dominio>` (de aquí salen los enlaces de las apps) | API          | Con un puerto distinto del 443, o en local |
| `PANEL_URL`       | `https://launchpad.<dominio>` (enlace de las alertas)       | Worker       | Con un puerto distinto del 443, o en local |
| `BASE_DOMAIN`     | `LP_BASE_DOMAIN`                                            | Worker       | No hace falta                              |
| `DATABASE_URL`    | `postgres://launchpad:<contraseña>@postgres:5432/launchpad` | API y worker | No hace falta                              |
| `REDIS_URL`       | `redis://redis:6379`                                        | API y worker | No hace falta                              |
| `CADDY_ADMIN_URL` | `http://10.201.0.2:2019`                                    | Worker       | No hace falta                              |
| `CADDY_CONTAINER` | `launchpad-caddy`                                           | Worker       | No hace falta                              |

`WEB_ORIGIN` tiene que ser **exactamente** la dirección con la que abres el panel. Si no coincide, el acceso falla con
«Origen no permitido».

Ojo con tu shell: si tienes **exportada** una variable que se llame como alguna de estas, Compose usa esa y no la del `.env`.

## Opcionales

### Puerto y dirección (Caddy)

| Variable        | Por defecto | Qué hace y cuándo tocarla                                                                                                  |
| --------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| `LP_HTTPS_PORT` | `443`       | Puerto HTTPS. Cámbialo si el 443 lo usa otro programa. En modo `local` tiene que ser `80`.                                 |
| `LP_HTTPS_BIND` | `0.0.0.0`   | IP del servidor en la que escucha. Pon una concreta si otro programa ya ocupa el puerto en otra IP (por ejemplo, una VPN). |

Con otro puerto hay que escribir también las tres direcciones, y pasar `LP_PORT=8443` al
[script del firewall](install.md#6-firewall):

```dotenv
LP_HTTPS_PORT=8443
WEB_ORIGIN=https://launchpad.example.com:8443
PUBLIC_BASE_URL=https://example.com:8443
PANEL_URL=https://launchpad.example.com:8443
```

### API y worker

| Variable              | Por defecto | Qué hace y cuándo tocarla                                                                                                                                                                             |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RESERVED_SUBDOMAINS` | vacío       | Subdominios que ningún proyecto puede pedir, separados por comas (`blog,correo`). Pon los de otros servicios de tu dominio. Ya están reservados `www`, `api`, `admin`, `launchpad`, `mail` y `caddy`. |
| `MASTER_KEY_PREVIOUS` | vacío       | Solo mientras [cambias la `MASTER_KEY`](#cambiar-la-master_key).                                                                                                                                      |

### API

| Variable                           | Por defecto | Límites  | Qué hace y cuándo tocarla                                                                                                  |
| ---------------------------------- | ----------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_TTL_HOURS`                | `168`       | 1–720    | Horas que dura tu sesión (7 días).                                                                                         |
| `LOGIN_RATE_LIMIT_MAX`             | `5`         | desde 1  | Intentos de acceso por minuto desde una misma IP.                                                                          |
| `WEBHOOK_PROJECT_LIMIT_PER_MIN`    | `60`        | 1–10000  | Entregas de GitHub por minuto y proyecto. Súbelo solo si un proyecto recibe más.                                           |
| `WEBHOOK_INVALID_IP_LIMIT_PER_MIN` | `30`        | 1–10000  | Peticiones con firma falsa por minuto e IP antes de responder 429.                                                         |
| `IMPORT_MAX_MB`                    | `1024`      | 1–100000 | Tamaño máximo, en MB, de un dump que subas para importar. Súbelo para una base de datos grande; hace falta disco de sobra. |

### Worker: despliegues

| Variable                     | Por defecto    | Límites | Qué hace y cuándo tocarla                                                                                                  |
| ---------------------------- | -------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `BUILD_TIMEOUT_MINUTES`      | `15`           | 1–120   | Plazo para clonar y construir. Súbelo si tus builds tardan más.                                                            |
| `HEALTH_TIMEOUT_SECONDS`     | `60`           | 5–600   | Plazo para que una versión nueva responda. Súbelo si alguna app tarda en arrancar.                                         |
| `LIVENESS_SECONDS`           | `10`           | 1–300   | Solo si no se puede descargar la imagen de `PROBE_IMAGE`: segundos que la app tiene que seguir viva para darla por buena.  |
| `DRAIN_SECONDS`              | `5`            | 0–300   | Segundos que la versión antigua sigue viva tras el cambio, para que acabe las peticiones en curso.                         |
| `PROBE_IMAGE`                | `busybox:1.37` | —       | Imagen con la que se comprueba por HTTP una app sin comprobación propia. Cámbiala si usas una copia en tu propio registro. |
| `RECONCILE_INTERVAL_SECONDS` | `30`           | 5–3600  | Cada cuánto se comparan la base de datos, Docker y Caddy, y se corrigen las diferencias.                                   |

### Worker: límites de las apps

Se aplican en el siguiente despliegue. Cada proyecto puede tener los suyos ([cómo](usage.md#límites-de-cpu-y-memoria)).

| Variable            | Por defecto | Qué hace y cuándo tocarla                                                                   |
| ------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `APP_CPUS`          | `0.5`       | CPU de una app que no fija la suya.                                                         |
| `APP_MEMORY_MB`     | `512`       | RAM de una app que no fija la suya. Al pasarse, Docker la mata y la reinicia.               |
| `APP_PIDS_LIMIT`    | `256`       | Procesos e hilos por app.                                                                   |
| `APP_MAX_CPUS`      | `2`         | Máximo que puede pedir un proyecto. El panel no admite más de 4, aunque aquí pongas más.    |
| `APP_MAX_MEMORY_MB` | `2048`      | Máximo que puede pedir un proyecto. El panel no admite más de 8192, aunque aquí pongas más. |

### Worker: bases de datos gestionadas

La CPU y la RAM se fijan al crear cada base de datos: cambiarlas aquí no afecta a las que ya existen.

| Variable        | Por defecto | Qué hace y cuándo tocarla                                                    |
| --------------- | ----------- | ---------------------------------------------------------------------------- |
| `DB_CPUS`       | `0.5`       | CPU de cada base de datos nueva.                                             |
| `DB_MEMORY_MB`  | `512`       | RAM de cada base de datos nueva (mínimo 128). Súbela si vas a guardar mucho. |
| `DB_PIDS_LIMIT` | `256`       | Procesos por base de datos (mínimo 32).                                      |

La hora de la copia diaria (03:00 de Madrid) no se puede cambiar.

### Worker: limpieza

| Variable                    | Por defecto | Límites | Qué hace y cuándo tocarla                                                                                                                                                |
| --------------------------- | ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `IMAGES_KEEP_PER_PROJECT`   | `3`         | 1–50    | Versiones anteriores de cada app que se conservan, además de la que está en marcha. Son a las que puedes volver. Bájalo si falta disco.                                  |
| `BUILD_CACHE_MAX_AGE_HOURS` | `0`         | 0–8760  | Borra la caché de builds con más de estas horas (`168`, una semana). `0` no la toca. Es común a todo el servidor: afecta también a lo que construyas fuera de Launchpad. |

### Worker: alertas y monitorización

| Variable              | Por defecto   | Qué hace y cuándo tocarla                                                                                                                                |
| --------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_WEBHOOK_URL` | vacío         | Dónde enviar las alertas. Es un secreto. Solo se aceptan direcciones `https` de Discord: con otra, el worker no arranca. Vacío: solo se ven en el panel. |
| `METRICS_CONCURRENCY` | `4`           | Contenedores que se miden a la vez (1–32).                                                                                                               |
| `PLATFORM_CONTAINERS` | `launchpad-*` | Contenedores que la página _Servidor_ agrupa como parte de Launchpad. Solo cambia cómo se ven.                                                           |

### Worker: redes internas

Tienen que ser `/16` y no chocar con otras redes del servidor. Cámbialas **antes del primer despliegue**: las redes que ya
existen conservan su rango.

| Variable               | Por defecto     | Para qué                                                   |
| ---------------------- | --------------- | ---------------------------------------------------------- |
| `APP_SUBNET_POOL`      | `10.202.0.0/16` | Una red para cada app.                                     |
| `DB_SUBNET_POOL`       | `10.203.0.0/16` | Una red para cada base de datos gestionada.                |
| `EXTERNAL_SUBNET_POOL` | `10.204.0.0/16` | Una red para cada [ruta externa](usage.md#rutas-externas). |

La red interna de Launchpad (`10.201.0.0/24`) no se cambia con una variable: está escrita en el compose y en el script del
firewall.

## Las que fija el compose

En producción, escribirlas en el `.env` no tiene efecto.

| Variable                       | Valor                        | Servicio     | Para qué                                                                       |
| ------------------------------ | ---------------------------- | ------------ | ------------------------------------------------------------------------------ |
| `NODE_ENV`                     | `production`                 | API y worker | Modo de ejecución.                                                             |
| `API_HOST`                     | `0.0.0.0`                    | API          | Escucha en su contenedor. No se publica en el servidor.                        |
| `TRUST_PROXY`                  | `10.201.0.2`                 | API          | Única IP, la de Caddy, de la que se acepta quién es el visitante.              |
| `BACKUPS_DIR`                  | `/var/lib/launchpad/backups` | API y worker | Copias de las bases de datos (volumen `launchpad_lp-backups`).                 |
| `IMPORTS_DIR`                  | `/var/lib/launchpad/imports` | API y worker | Dumps subidos para importar (volumen `launchpad_lp-imports`).                  |
| `BUILD_ROOT`                   | `/var/lib/launchpad/builds`  | Worker       | Carpeta temporal de los builds (volumen `launchpad_lp-builds`).                |
| `HOST_PROC_PATH`               | `/host/proc`                 | Worker       | De dónde lee la CPU y la RAM del servidor.                                     |
| `HOST_DISK_PATH`               | `/host/diskprobe`            | Worker       | Con qué carpeta mide el disco (`/var/lib/launchpad/diskprobe` en el servidor). |
| `LP_ADMIN_LISTEN`              | `10.201.0.2:2019`            | Caddy        | Dirección de su API de administración, solo en la red interna.                 |
| `LP_PANEL_API`, `LP_PANEL_WEB` | `api:4000`, `web:80`         | Caddy        | A dónde reenvía el panel.                                                      |
| `POSTGRES_USER`, `POSTGRES_DB` | `launchpad`                  | Postgres     | Usuario y base de datos de Launchpad.                                          |

- **`API_PORT`** (`4000`) sí se lee del `.env`, pero no la cambies: Caddy busca la API en el 4000 y el panel dejaría de
  funcionar.
- **`CLOUDFLARE_API_TOKEN`** llega vacía a la API y al worker, y **`DISCORD_WEBHOOK_URL`** llega vacía a la API. Cada
  secreto lo tiene solo quien lo usa.

## Solo en desarrollo y pruebas

En un servidor no se usan. El entorno local tiene su propio [`.env.example`](../.env.example), con otros valores.

| Variable                                                                        | Para qué                                                                                                 |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `CADDY_ADMIN_HOST`                                                              | Worker: cabecera `Host` para llegar a la API de administración de Caddy a través de un puerto publicado. |
| `DATABASE_URL_TEST`, `REDIS_URL_TEST`                                           | Base de datos y Redis de los tests. **Se vacían en cada prueba.**                                        |
| `VITE_API_PROXY`                                                                | Panel en desarrollo: a qué API reenvía (`http://127.0.0.1:4000`).                                        |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`                                              | Crear el administrador sin preguntas. También sirven en un servidor, solo para esa orden.                |
| `LP_WEBHOOK_SECRET`                                                             | Secreto con el que se firma una entrega de prueba.                                                       |
| `LP_TEST_EXTERNAL_DATABASE_URL`, `LP_TEST_GITHUB_TOKEN`, `LP_TEST_PRIVATE_REPO` | Activan tests opcionales.                                                                                |

Cómo se usan: [Desarrollo](development.md).

## Cambiar la MASTER_KEY

Hazlo si crees que alguien la ha visto. No corta las apps, y si algo falla no se cambia nada.

1. Haz una [copia externa](backups.md#copia-externa).
2. Genera la clave nueva con `openssl rand -base64 32` y guárdala en tu gestor de contraseñas. **Conserva también la
   antigua**: las copias que ya tienes siguen cifradas con ella.
3. En el `.env`, pon la nueva en `MASTER_KEY` y la que había en `MASTER_KEY_PREVIOUS`.
4. Aplica y vuelve a cifrar todo:

   ```bash
   lp up -d api worker
   lp run --rm api node dist/scripts/rotate-keys.mjs
   ```

   Deberías ver cuántos secretos se han vuelto a cifrar y, al final, `Hecho. Ya se puede quitar MASTER_KEY_PREVIOUS…`.
   Si dice `Rotación abortada, no se ha modificado nada`, no sigas: el mensaje explica qué falla.

5. Borra la línea `MASTER_KEY_PREVIOUS` del `.env` y aplica otra vez: `lp up -d api worker`.

Esto protege los secretos **guardados**. Si alguien tuvo la clave y también una copia de la base de datos, cambia además los
propios secretos: tokens de GitHub, contraseñas y claves de tus apps.

## Si algo no arranca

La API y el worker comprueban sus variables al arrancar. Si alguna está mal, se detienen y dicen cuál, sin enseñar su valor:

```bash
lp logs --tail 20 api worker
```

```text
Configuración de entorno inválida:
  - DISCORD_WEBHOOK_URL: Debe ser una URL de webhook de Discord (https://discord.com/api/webhooks/...)
```

Caddy hace lo mismo, con mensajes que empiezan por `lp-caddy:`: `docker logs --tail 20 launchpad-caddy`. Corrige la variable y
repite `lp up -d`. Más casos en [Solución de problemas](troubleshooting.md#arranque).
