# Guía de uso

Para después de [instalar](install.md). Cada apartado se puede leer suelto.

- **Publicar:** [crear un proyecto](#crear-un-proyecto) · [qué repositorios valen](#qué-repositorios-valen) ·
  [repos privados](#repos-privados) · [desplegar](#desplegar) · [con cada push](#desplegar-con-cada-push) ·
  [volver atrás](#volver-a-una-versión-anterior)
- **Configurar una app:** [variables](#variables-de-entorno) · [migraciones, etapas y límites](#apps-completas) ·
  [bases de datos](#bases-de-datos)
- **Vigilar:** [estado, logs y alertas](#estado-logs-y-alertas) · [el servidor](#el-servidor) ·
  [rutas externas](#rutas-externas)
- **Cuenta y proyectos:** [tu contraseña](#tu-contraseña) · [parar, editar y borrar](#parar-editar-y-borrar)

## Crear un proyecto

Un proyecto une una rama de un repositorio con un subdominio. En **Proyectos**, pulsa **Nuevo proyecto**:

| Campo                 | Qué poner                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| Nombre                | Minúsculas, números y guiones. Único.                                                                         |
| Repositorio de GitHub | `https://github.com/usuario/repo`. Solo GitHub.                                                               |
| Rama                  | La que se publica. Por defecto, `main`.                                                                       |
| Subdominio            | La app quedará en `https://<subdominio>.example.com`.                                                         |
| Puerto interno        | Launchpad se lo pasa a la app en la variable `PORT`. Déjalo en 3000, salvo que tu `Dockerfile` use otro fijo. |
| Ruta del healthcheck  | La página que tiene que responder bien antes de publicar una versión. Por defecto, `/`.                       |

_Avanzado_ es para apps con migraciones, etapas o más memoria: [Apps completas](#apps-completas).

## Qué repositorios valen

Launchpad mira la **raíz** del repo y usa lo primero que encuentre:

| Si hay…                                | Hace esto                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `Dockerfile`                           | Lo construye tal cual.                                                                           |
| `package.json` con script `start`      | Instala, ejecuta `build` si existe y arranca con `start`. Node 24.                               |
| `package.json` solo con script `build` | Ejecuta `build` y sirve la carpeta `dist/`. Las rutas desconocidas devuelven `index.html` (SPA). |
| `index.html`                           | Publica **todo** el repo como sitio estático, salvo `.git` y lo que excluya tu `.dockerignore`.  |

Usa pnpm, Yarn o npm según el fichero de bloqueo que encuentre. Para lo demás (Python, Go, PHP, otra versión de Node, un
proyecto en una subcarpeta…) añade un `Dockerfile` en la raíz. Launchpad nunca cambia los ficheros de tu repo.

**Lo que tiene que cumplir tu app:**

- **Escuchar en el puerto de la variable `PORT` y en todas las interfaces** (`0.0.0.0`). Si solo escucha en `localhost`,
  los visitantes verán un error 502.
- **No ejecutarse como `root`.** Un `Dockerfile` propio debe terminar con `USER node`, `USER 1000` o similar. Si no, no se
  publica.
- **No guardar nada en su disco.** Las apps no tienen volúmenes: cada despliegue empieza con un contenedor limpio. Usa una
  [base de datos](#bases-de-datos) o un almacenamiento externo.
- **Hablar HTTP**, sin certificado: el HTTPS lo pone Launchpad. No se pueden publicar otros puertos.

## Repos privados

1. En GitHub: _Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token_.
   - _Repository access_: **Only select repositories**, y elige solo ese repo.
   - _Permissions_: **Contents: Read-only**, nada más.
   - Ponle caducidad y apúntala: cuando caduque, los despliegues fallarán.
2. En el proyecto, en _Repositorio privado_, pega el token y pulsa **Guardar token**. No se puede volver a ver, solo
   reemplazar o quitar.
3. Despliega. El log dice `Clonando … con el token del repo privado`.

## Desplegar

Pulsa **Desplegar**. Verás el log en directo. Con la estrategia por defecto, esto es lo que pasa:

```mermaid
flowchart LR
  A["Clonar la rama"] --> B["Construir la imagen"] --> C["Arrancar la versión nueva"] --> D{"¿Responde?"}
  D -->|"Sí"| E["Recibe las visitas"] --> F["Se para la anterior"]
  D -->|"No"| G["Fallido: sigue la anterior"]
```

Si algo falla, tu web sigue como estaba, y el motivo está al final del log. Los más habituales:
[Un despliegue falla](troubleshooting.md#un-despliegue-falla).

Los despliegues van de uno en uno en todo el servidor: si hay otro en marcha, el tuyo espera «En cola».

| Estado       | Significa                                                              |
| ------------ | ---------------------------------------------------------------------- |
| En cola      | Espera su turno.                                                       |
| Construyendo | Clonando y construyendo. Tiene 15 minutos.                             |
| Arrancando   | La versión nueva está en marcha y se comprueba que responde.           |
| En marcha    | Es la que reciben los visitantes.                                      |
| Detenido     | Estuvo en marcha y ya no. Si conserva su imagen, puedes volver a ella. |
| Fallido      | No se publicó.                                                         |
| Descartado   | Un push con el proyecto parado o los despliegues automáticos en pausa. |

### Cómo sabe que una versión está lista

Tiene 60 segundos para responder. Qué se le pide depende de la app, y lo dice la página del despliegue:

| Tu repo                        | Comprobación                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Sin `Dockerfile`               | La ruta del healthcheck tiene que responder 2xx o 3xx.                                                     |
| `Dockerfile` con `HEALTHCHECK` | Manda el tuyo.                                                                                             |
| `Dockerfile` sin `HEALTHCHECK` | Se pide `/` por HTTP y vale cualquier respuesta, incluso un error. Añade un `HEALTHCHECK` para afinar más. |

### Sin corte o con corte breve

En _Editar → Avanzado → Estrategia de cambio de versión_:

- **Sin corte (zero-downtime)**, la de por defecto. La versión nueva arranca mientras la anterior sigue sirviendo. Durante
  unos segundos conviven las dos contra la misma base de datos: haz migraciones compatibles con la versión anterior
  (primero añadir; quitar, en un despliegue posterior).
- **Recrear (corte breve)**, para apps que no admiten dos copias a la vez. Para la anterior antes de arrancar la nueva. La
  web responde 502 desde ese momento hasta que la nueva está lista, y eso **incluye las migraciones**: si tardan cinco
  minutos, son cinco minutos sin web. Si algo falla antes de publicarse, la anterior vuelve a arrancar.

Con las dos, cada cambio de versión de cualquier app corta un instante las conexiones abiertas (WebSockets, SSE) de
**todas**. El cliente debe reconectar.

## Desplegar con cada push

Se activa en _Webhook de GitHub_; los pasos están en la [instalación](install.md#9-desplegar-con-cada-git-push).

- Se construye el último commit de la rama en ese momento, no el que anuncia el push.
- Varios pushes durante un despliegue se agrupan: al terminar se hace uno más, con lo último.
- Un push a otra rama no hace nada. A un proyecto **parado**, tampoco.
- Para dejar de desplegar solo sin borrar el webhook, desmarca _Deploy automático con cada push_.

_Últimas entregas_ dice qué se hizo con cada push. Si GitHub muestra un error, mira
[El webhook responde 401](troubleshooting.md#el-webhook-responde-401).

## Volver a una versión anterior

En _Historial de deploys_, pulsa **Volver** en una versión detenida. Se ejecuta la misma imagen de entonces, sin construir
nada.

- **Los despliegues automáticos se quedan en pausa**, para que el siguiente push no deshaga la vuelta atrás. Cuando lo
  arregles, pulsa **Reanudar deploys automáticos**.
- **La base de datos no vuelve atrás**, y las migraciones no se deshacen. El panel avisa si hubo alguna entre medias.
- Usa las variables de entorno de ahora, no las de entonces.
- Solo se puede volver a versiones que llegaron a estar en marcha y que conservan su imagen: las tres últimas
  ([cómo guardar más](configuration.md#worker-limpieza)).

## Variables de entorno

En el proyecto, en _Variables de entorno_, pulsa **Añadir variable**, o **Importar .env** para pegar varias a la vez.

| Ámbito              | Para qué                                                         | ¿Quién puede verla?                                                                   |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `runtime` (secreto) | Contraseñas, claves de API, la URL de una base de datos externa. | Solo la app. No se vuelve a mostrar, ni a ti.                                         |
| `build` (pública)   | Valores que se graban al construir: `VITE_…`, `NEXT_PUBLIC_…`.   | Cualquiera que visite la web, si acaba en su JavaScript. **Nunca pongas un secreto.** |

**Guardar no aplica nada.** Aparece «cambios sin aplicar» con el botón que toca:

- **Aplicar**, si solo cambiaron variables `runtime`: vuelve a arrancar la misma imagen con ellas.
- **Desplegar de nuevo**, si cambió alguna de `build`: hay que construir otra vez.

Conviene saber:

- Con un `Dockerfile` propio, declara cada variable de `build` con `ARG NOMBRE` en la etapa que la use.
- Al importar, las que ya existen se sobrescriben y no se expanden referencias como `${OTRA}`.
- `PORT`, `HOSTNAME`, `PATH`, `HOME` y los nombres que empiezan por `LD_`, `LAUNCHPAD_` o `LP_` están reservados.
- En los logs que enseña el panel, los valores se sustituyen por `[oculto:NOMBRE]`. Es una ayuda, no una garantía: no se
  ocultan los de menos de 6 caracteres ni los que la app imprima transformados.
- Caben 100 variables por proyecto, de hasta 32 KB cada una y 64 KB en total.

## Apps completas

En _Editar → Avanzado_, para apps con un `Dockerfile` de varias etapas, migraciones o más recursos.

### Etapa del Dockerfile

En _Etapa del Dockerfile (build target)_, el nombre de la etapa que se publica (`FROM … AS web` → `web`). Vacío, la
última. Si no existe, el despliegue falla y enseña las que hay.

### Migraciones (release command)

Una orden que se ejecuta **una vez por despliegue**, antes de que la versión nueva reciba visitas. Si termina con error o
se pasa de tiempo, el despliegue falla y la versión nueva no se publica.

Por ejemplo, con este `Dockerfile`:

```dockerfile
FROM node:24-alpine AS base
WORKDIR /app
COPY --chown=node:node . .
RUN npm ci
USER node

FROM base AS migrate
CMD ["node", "scripts/migrate.js"]

FROM base AS web
CMD ["node", "server.js"]
```

| Campo                         | Valor                              |
| ----------------------------- | ---------------------------------- |
| Etapa del Dockerfile          | `web`                              |
| Etapa de la imagen de release | `migrate`                          |
| Release command               | (vacío: usa el `CMD` de esa etapa) |

- **Sin una etapa aparte**, deja vacía la segunda y escribe la orden en _Release command_, **un argumento por línea** y sin
  shell: `node` en la primera línea y `scripts/migrate.js` en la segunda.
- Recibe las mismas variables `runtime` y llega a la misma base de datos que la app. No recibe `PORT`.
- Tiene 300 segundos; se puede cambiar entre 10 y 1800 en _Timeout del release_.
- No se ejecuta al volver a una versión anterior ni al pulsar **Aplicar** o **Arrancar**.

### Límites de CPU y memoria

Por defecto, 0,5 CPU y 512 MB de RAM. En _CPU_ y _RAM (MB)_ puedes poner otros, hasta 2 CPU y 2048 MB
([cómo subir ese tope](configuration.md#worker-límites-de-las-apps)).

Una app que se pasa de memoria se detiene y se reinicia. Lo verás en _Monitorización_, en «Última caída», y en una alerta.

Al cambiar límites o estrategia, la versión en marcha sigue con los de antes hasta que pulses **Aplicar**.

## Bases de datos

Un PostgreSQL 17 para cada proyecto. Solo lo alcanza su app: no tiene puertos abiertos, ni siquiera en el servidor.

### Crear

En el proyecto, en _Base de datos_:

1. Elige el tipo. **PostgreSQL 17** es lo normal; **PostgreSQL 17 + pgvector**, para búsquedas por vectores. No se puede
   cambiar después.
2. Deja marcado _Inyectar la URL en la app como_ `DATABASE_URL`, o cambia el nombre si tu app espera otro.
3. Pulsa **Crear base de datos** y espera a «Lista».
4. La app recibe la URL en el siguiente despliegue, o al pulsar **Aplicar** en las variables.

La URL se enseña sin la contraseña, porque fuera de esa app no sirve. Es sin TLS: si tu librería lo exige, desactívalo.

### Copiar y restaurar

- Se hace una copia diaria sola. **Copia ahora** hace otra en el momento, y **Descargar** te la da en un fichero.
- **Restaurar** reemplaza **todos** los datos por los de la copia. Antes hace otra de lo que hay y, si algo falla, deja la
  base de datos como estaba. Mientras dura, la app puede dar errores.

> Las copias están en el mismo disco que la base de datos. Para no perderlas con el servidor, haz también la
> [copia externa](backups.md#copia-externa).

### Importar una base de datos

**Importar un dump** reemplaza todos los datos por los de un fichero, con una copia previa. Solo admite el formato propio de
`pg_dump`, de PostgreSQL 17 o anterior:

```bash
pg_dump -Fc --no-owner --no-acl -d mi_base > copia.dump
```

**¿Tienes un fichero `.sql`?** Cárgalo en un PostgreSQL temporal y saca de ahí el dump. Hazlo solo con ficheros de los que te
fíes, porque un `.sql` puede contener órdenes que se ejecutan al cargarlo:

```bash
docker run -d --name conversion -e POSTGRES_PASSWORD=temporal postgres:17-alpine
until docker exec conversion pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
docker exec -i conversion psql -U postgres < copia.sql
docker exec conversion pg_dump -U postgres -Fc --no-owner --no-acl -d postgres > copia.dump
docker rm -f -v conversion
```

Los avisos `role "…" does not exist` son normales. Si el `.sql` crea su propia base de datos, pon su nombre en lugar del
segundo `postgres` de la línea de `pg_dump` (`-d postgres`).

El tamaño máximo es de 1 GB ([cómo subirlo](configuration.md#api)), y hace falta espacio libre en el servidor.

### Mudar la base de datos de una app

De un contenedor tuyo a una gestionada, con la app ya desplegada en Launchpad:

1. En el origen, mira la versión: `docker exec <contenedor> postgres --version`. Tiene que ser 17 o anterior.
2. En el proyecto, crea la base de datos **sin** marcar _Inyectar la URL_: la app sigue usando la suya.
3. Para la app, para que nadie escriba entre medias, y saca el dump:

   ```bash
   docker exec <contenedor> sh -c \
     'pg_dump -Fc --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > app.dump
   ```

4. **Importar un dump** → elige `app.dump`. En el registro de la base de datos deberías ver «Dump importado».
5. Borra tu variable `DATABASE_URL`, marca _Inyectar en la app como_ y pulsa **Desplegar**.
6. Comprueba los datos en la app. Guarda la base de datos antigua, parada, unos días antes de borrarla.

### Contraseña, versión y borrado

- **Rotar contraseña** crea una nueva y vuelve a arrancar la app con ella. Durante unos segundos, sus conexiones nuevas
  fallan.
- **Actualizar** aparece cuando la versión de Launchpad que tienes trae un PostgreSQL 17 más reciente. Hace una copia y
  recrea el contenedor: unos segundos sin base de datos.
- **Pasar a otra versión mayor** no es automático: descarga una copia, borra la base de datos, créala de nuevo e importa la
  copia. Hoy Launchpad solo incluye la 17.
- **Borrar base de datos** pide el nombre del proyecto y ofrece una copia final, que se guarda 30 días.

## Estado, logs y alertas

En cada proyecto, _Monitorización_ enseña si está sano, sus reinicios, la CPU y la memoria de la última hora, y por qué se
cayó la última vez. **Ver logs en directo** muestra lo que imprime la app desde las últimas 200 líneas.

**Alertas.** Se ven en _Alertas_ y, si lo [configuras](install.md#10-alertas-en-discord-opcional), llegan a Discord:

| Alerta                     | Cuándo                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| Deploy fallido             | Un despliegue no se publica.                                                             |
| Contenedor caído           | Una app se detiene sola, pasa su límite de memoria o deja de responder a su healthcheck. |
| Reinicios repetidos        | Tres o más reinicios en 10 minutos.                                                      |
| Base de datos caída        | Una base de datos se detiene, no responde o ha perdido sus datos.                        |
| Copia de seguridad fallida | Una copia no se pudo hacer.                                                              |

No se repite la misma alerta de un proyecto en 15 minutos. **Silenciar alertas**, en el proyecto, las apaga para él.

**De esto no avisa nadie:** el disco casi lleno, el certificado o un token a punto de caducar, y que se caiga el propio
Launchpad o el servidor. Para lo último, usa un servicio externo que consulte cada pocos minutos la dirección de tu app y
`https://launchpad.example.com/api/health`, que responde `{"status":"ok"}`.

## El servidor

**Servidor** enseña la CPU, la memoria y el disco de la máquina, y **todos** sus contenedores, también los que no son de
Launchpad. Solo se miran: desde aquí no se arranca ni se para nada.

- _Avisos de seguridad_ señala los que tienen un puerto abierto a cualquiera, el socket de Docker, privilegios o la red del
  servidor. Los de Launchpad también salen: Caddy publica el puerto 443 y el worker usa el socket de Docker.
- Los logs de un contenedor ajeno están apagados. **Activar logs…** los enseña **tal cual**: Launchpad no conoce sus
  secretos y no puede ocultarlos. Queda registrado, y **Desactivar logs** los vuelve a apagar.

## Rutas externas

Para dar un subdominio con HTTPS a un contenedor de este servidor que no despliega Launchpad.

1. En **Rutas externas**, pulsa **Nueva ruta**:

   | Campo                 | Ejemplo      | Qué es                                                              |
   | --------------------- | ------------ | ------------------------------------------------------------------- |
   | Subdominio            | `blog`       | Quedará en `https://blog.example.com`.                              |
   | Red dedicada          | `blog`       | Launchpad crea la red `launchpad-ext-blog`.                         |
   | Contenedor de destino | `blog-web-1` | Su nombre, o un alias en esa red. No vale una IP.                   |
   | Puerto                | `8080`       | El puerto HTTP **dentro** del contenedor. No hace falta publicarlo. |

   Al principio dirá «no aplicada»: falta conectar el destino.

2. En el `docker-compose.yml` de ese servicio, añade la red sin quitar la que ya tiene:

   ```yaml
   services:
     web:
       networks: [default, launchpad]

   networks:
     launchpad:
       name: launchpad-ext-blog
       external: true
   ```

3. Aplica con `docker compose up -d` en ese servicio. En medio minuto, la ruta pasa a «activa».

- **La IP del visitante** llega en `X-Forwarded-For`. Configura tu servicio para fiarse solo de la _IP de Caddy_ que enseña
  la ruta: es fija.
- Pon el subdominio en [`RESERVED_SUBDOMAINS`](configuration.md#api-y-worker) para que ningún proyecto lo ocupe.
- Al borrar una ruta, Caddy se desconecta de la red, pero la red se queda: borrarla impediría arrancar a tu servicio. Cuando
  la quites también de su compose: `docker network rm launchpad-ext-blog`.

## Tu contraseña

La sesión dura 7 días. Para cambiar la contraseña, o si la has olvidado, en el servidor:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
lp run --rm api node dist/scripts/create-admin.mjs --reset
```

Pide dos veces la contraseña nueva. Deberías ver `Contraseña de "…" actualizada y sesiones cerradas.`: hay que volver a
entrar en todos los dispositivos. No hay doble factor, así que usa una contraseña larga y única.

## Parar, editar y borrar

- **Parar** detiene la app: su dirección responde 503 con «Aplicación detenida». Los pushes no la despliegan. **Arrancar**
  la devuelve sin construir nada.
- **Editar** cambia cualquier dato. El subdominio cambia **al guardar**, y el antiguo deja de funcionar. La rama, el puerto
  y el healthcheck se aplican en el siguiente despliegue.
- **Borrar** elimina el proyecto con sus variables, su webhook, su historial y su base de datos. Deja marcada la copia
  final si quieres conservar los datos 30 días: aparecerá al final de la lista de proyectos. Borra también el webhook en GitHub.
