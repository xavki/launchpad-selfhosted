# Arquitectura

Cómo está hecho Launchpad por dentro y por qué. Para instalarlo o usarlo no hace falta leer esto: empieza por
[install.md](install.md) y [usage.md](usage.md). Las medidas de seguridad están en [security.md](security.md).

- [Vista general](#vista-general)
- [Decisiones y lo que cuestan](#decisiones-y-lo-que-cuestan)
- [Colas y cerrojos](#colas-y-cerrojos)
- [Cómo se construye una app](#cómo-se-construye-una-app)
- [Estados de un deploy](#estados-de-un-deploy)
- [Cambio de versión sin caída](#cambio-de-versión-sin-caída)
- [Recuperación tras una caída](#recuperación-tras-una-caída)
- [Webhooks de GitHub](#webhooks-de-github)
- [Rollback](#rollback)
- [Variables de entorno](#variables-de-entorno)
- [Bases de datos gestionadas](#bases-de-datos-gestionadas)
- [Monitorización, logs y alertas](#monitorización-logs-y-alertas)
- [Redes](#redes)
- [Rutas externas](#rutas-externas)
- [Caddy](#caddy)
- [Limpieza de imágenes](#limpieza-de-imágenes)
- [Cómo se prueba](#cómo-se-prueba)
- [Qué haría falta para crecer](#qué-haría-falta-para-crecer)

## Vista general

```mermaid
flowchart LR
  user(["Navegador"]) -->|"443"| caddy["Caddy<br/>HTTPS y rutas"]
  github(["GitHub"]) -->|"webhook firmado"| caddy
  caddy --> web["Panel<br/>ficheros estáticos"]
  caddy --> api["API<br/>Fastify"]
  caddy --> app["Tu app"]
  api --> pg[("PostgreSQL<br/>fuente de verdad")]
  api -->|"encola"| redis[("Redis<br/>colas y logs en directo")]
  redis --> worker["Worker<br/>único que toca Docker y Caddy"]
  worker --> pg
  worker -->|"cambia las rutas"| caddy
  worker -->|"socket"| docker["Docker Engine"]
  docker --> app
  docker --> appdb[("PostgreSQL<br/>de la app")]
  app --> appdb
  worker -->|"alertas"| discord(["Discord"])
```

| Pieza      | Qué hace                                                                                                    | Código            |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ----------------- |
| Panel      | Web en React. Son ficheros estáticos: todo pasa por la API                                                  | `apps/web`        |
| API        | Sesión, proyectos, deploys y webhooks. Guarda lo que se quiere hacer y lo encola                            | `apps/api`        |
| Worker     | Clona, construye, arranca, cambia rutas, hace copias, mide y avisa                                          | `apps/worker`     |
| PostgreSQL | Dice qué debe estar en marcha. Guarda también el historial, los logs de los deploys y los secretos cifrados | `packages/db`     |
| Redis      | Colas de trabajo (BullMQ) y lo que es en directo: logs, métricas                                            |                   |
| Caddy      | Recibe todo el tráfico, pone el HTTPS y lo reparte                                                          | `infra/caddy`     |
| Compartido | Tipos, reglas de validación y cifrado que usan los demás                                                    | `packages/shared` |

## Decisiones y lo que cuestan

| Decisión                                                              | Por qué                                                                                                       | Qué cuesta                                                                                 |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| La API no toca Docker ni Caddy                                        | Quien recibe peticiones de Internet no puede controlar el servidor: el socket de Docker equivale a ser root   | Toda acción pasa por una cola. La API responde «aceptado», no «hecho»                      |
| Un solo worker, el único que escribe en Docker y en Caddy             | Nunca hay dos cambios a la vez sobre los mismos contenedores, y para asegurarlo basta un cerrojo en memoria   | Un deploy espera al anterior, aunque sea de otro proyecto. No sirve para varios servidores |
| PostgreSQL es la fuente de verdad, y Docker y Caddy se ajustan a ella | Tras una caída siempre se sabe qué debería haber                                                              | Hay que comparar y corregir de forma periódica                                             |
| Los trabajos no se reintentan solos                                   | Repetir a ciegas medio deploy o media restauración es peor que mirar cómo quedó y decidir                     | Cada operación necesita su propia recuperación                                             |
| Caddy se configura por su Admin API                                   | Cambiar una ruta es una sola operación, sin escribir ficheros ni reiniciar                                    | Las rutas viven en memoria: si Caddy se reinicia, hay que reponerlas                       |
| Un certificado comodín (`*.example.com`) por DNS                      | Publicar una app no pide ningún certificado, y no hace falta el puerto 80                                     | Dependes de Cloudflare y de que su token siga siendo válido                                |
| BuildKit por línea de comandos; lo demás con `dockerode`              | `dockerode` construye con el sistema antiguo de Docker, que está obsoleto y no admite la sintaxis de BuildKit | Hay que lanzar y vigilar un proceso (`apps/worker/src/docker-build.ts`)                    |
| Una red de Docker por proyecto                                        | Una app no puede ver a las demás                                                                              | Caddy tiene que estar en todas                                                             |
| Logs en directo con SSE sobre Redis Streams                           | Van en un solo sentido y por HTTP normal, y al reconectar se sigue por la última línea recibida               | Una conexión abierta por visor. Al terminar, el log se guarda en PostgreSQL                |

## Colas y cerrojos

Hay **un proceso worker con dos colas**, y cada una hace un trabajo a la vez:

- `builds`: deploys, parar, arrancar, limpiar un proyecto borrado y cambiar rutas.
- `db`: crear bases de datos, copias, restauraciones, importaciones y contraseñas. Va aparte para que una copia
  larga no frene los deploys.

Para que no se pisen hay tres protecciones:

- **Un cerrojo en memoria** (`apps/worker/src/lock.ts`) entre los trabajos de `builds` y la reconciliación
  periódica. La reconciliación no espera: si hay un trabajo en marcha, esa vuelta solo repone las rutas que falten.
- **Un cerrojo por proyecto** para todo lo que toca su base de datos.
- **Restaurar y desplegar se excluyen.** Con un deploy en curso no se puede restaurar ni importar, y al revés. Un
  push que llega durante una restauración espera a que termine. La API lo comprueba al recibir la petición
  (`apps/api/src/lib/deploy-guards.ts`) y el worker otra vez antes de actuar, porque los dos pueden empezar a la
  vez.

**Si Redis no responde,** la API espera 3 segundos, responde un error y retira el trabajo: algo que se dio por
fallido no puede ejecutarse solo más tarde. Si la API muere justo después de guardar un deploy y antes de
encolarlo, el worker ve al cabo de un minuto que no tiene trabajo, lo marca como fallido y avisa
(`apps/worker/src/sweep.ts`).

## Cómo se construye una app

`apps/worker/src/pipeline.ts`:

1. **Clona** el último commit de la rama en un directorio temporal, que se borra siempre al terminar.
2. **Decide cómo construir**, mirando solo la raíz del repositorio y por este orden: un `Dockerfile`; un
   `package.json` con `start` (servidor Node) o solo con `build` (web, que sirve Caddy); un `index.html`. Para lo
   demás hace falta un `Dockerfile`.
3. Si no hay `Dockerfile`, lo **genera fuera del clon** y lo pasa con `-f`. Los ficheros del repositorio no se
   tocan.
4. **Construye** con `docker buildx build`, lanzado sin shell y con un plazo (15 minutos por defecto).
5. Etiqueta la imagen como `launchpad/<id del proyecto>:<id del deploy>`. Lleva el id, no el nombre, para que
   renombrar un proyecto no afecte a sus imágenes.

Se despliega siempre el código que hay en la rama **en ese momento**, no el del instante en que se pidió.

## Estados de un deploy

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> building: el worker lo toma
  building --> starting: imagen lista
  building --> discarded: el push ya no procede
  starting --> running: sano y con la ruta cambiada
  running --> stopped: llega otra versión o se para
  stopped --> starting: se vuelve a arrancar
  queued --> failed
  building --> failed
  starting --> failed
```

| Estado      | Significado                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `queued`    | En la cola                                                                                                          |
| `building`  | Clonando y construyendo. En un rollback o al aplicar variables se pasa por aquí sin construir nada                  |
| `starting`  | El contenedor nuevo arranca y se comprueba. La versión anterior sigue sirviendo, salvo con la estrategia «recrear»  |
| `running`   | Recibe el tráfico. Hay uno como mucho por proyecto                                                                  |
| `stopped`   | Funcionó y ya no está en marcha                                                                                     |
| `failed`    | Falló en algún paso. Con la estrategia normal, la versión anterior no se ha tocado                                  |
| `discarded` | Un push que se descartó a propósito, porque el proyecto está parado o su deploy automático en pausa. No es un fallo |

Dos índices únicos parciales de PostgreSQL impiden que un proyecto tenga dos deploys activos o dos en marcha,
también con peticiones simultáneas. El **estado del proyecto no se guarda**: se deduce de sus deploys, así que no
pueden contradecirse.

`built` aparece en el esquema por deploys muy antiguos. Ya no se produce.

## Cambio de versión sin caída

`startRelease()` en `apps/worker/src/runtime.ts`:

```mermaid
sequenceDiagram
  autonumber
  participant O as GitHub o panel
  participant A as API
  participant P as PostgreSQL
  participant W as Worker
  participant D as Docker
  participant C as Caddy
  O->>A: push firmado o botón «Desplegar»
  A->>P: deploy en estado queued
  A-->>W: trabajo en la cola
  W->>P: building
  W->>D: clonar y construir la imagen
  W->>P: starting
  opt con comando de release
    W->>D: ejecutarlo en un contenedor temporal
  end
  W->>D: arrancar el contenedor nuevo
  Note over W,C: La versión anterior sigue recibiendo el tráfico
  loop hasta que responda o venza el plazo
    W->>D: comprobar la salud
  end
  W->>C: apuntar la ruta al contenedor nuevo
  W->>P: anterior a stopped y nueva a running, en una transacción
  Note over W,D: 5 segundos para las peticiones en curso
  W->>D: borrar el contenedor anterior
```

**El orden importa.** Primero se cambia la ruta y después se confirma en PostgreSQL. Si el worker muere entre las
dos cosas, la ruta dice la verdad: la versión nueva ya está sirviendo, y la recuperación solo tiene que
confirmarlo. Si algo falla antes de cambiar la ruta, se borra el contenedor nuevo y la versión anterior sigue como
estaba.

**Cómo se sabe que la versión nueva funciona** (`apps/worker/src/health.ts`):

| Caso                                  | Qué se comprueba                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile` generado por Launchpad   | Petición HTTP a la ruta de salud del proyecto. Vale un 2xx o un 3xx                                                 |
| `Dockerfile` propio con `HEALTHCHECK` | Lo que diga ese `HEALTHCHECK`                                                                                       |
| `Dockerfile` propio sin él            | Un contenedor pequeño en la red del proyecto hace una petición HTTP. Vale cualquier respuesta                       |
| Si esa sonda no se puede ejecutar     | Solo que el proceso siga vivo unos segundos. **No demuestra que atienda peticiones**, y el log y el panel lo avisan |

El plazo es de 60 segundos (`HEALTH_TIMEOUT_SECONDS`). Un reinicio durante el arranque cuenta como fallo, para que
la política de reinicio no esconda una app que se cae una y otra vez.

**Comando de release.** Sirve para migraciones. Se ejecuta en un contenedor temporal, antes de arrancar la versión
nueva, con sus variables y su base de datos. Si falla, la versión nueva no arranca y se queda la anterior. Lo que
la migración ya hubiera cambiado en la base de datos no se deshace.

**Estrategia «recrear».** Para apps que no admiten dos copias a la vez. Para la versión anterior antes de arrancar
la nueva, así que **sí hay corte**. Si la nueva falla, vuelve a arrancar la anterior.

**Límites de «sin caída»:**

- **WebSockets, SSE y descargas largas se cortan.** Caddy recarga su configuración con cada cambio de ruta, también
  de otro proyecto, y según su documentación eso cierra los WebSockets abiertos. Launchpad no lo ha medido con uno
  real. Las demás peticiones en curso tienen 30 segundos para terminar. Los clientes tienen que reconectar.
- **Durante unos segundos conviven dos versiones**, con el doble de memoria. Lo que la app guarde en memoria o en
  su disco no se comparte, y se pierde en cada deploy: no hay volúmenes para las apps.
- **Las migraciones deben ser compatibles con la versión anterior**, que sigue funcionando mientras se aplican.

## Recuperación tras una caída

`apps/worker/src/sweep.ts` y `apps/worker/src/reconcile.ts`. Un trabajo que se cortó no se repite: al arrancar, el
worker mira en qué estado quedó cada deploy y qué hay de verdad en Docker y en Caddy.

```mermaid
flowchart TD
  boot["El worker arranca"] --> state{"¿Cómo quedó<br/>el deploy?"}
  state -->|"queued"| job{"¿Sigue en<br/>la cola?"}
  job -->|"sí"| run["Se ejecuta"]
  job -->|"no"| alert["failed, con alerta"]
  state -->|"building"| alert
  state -->|"starting"| route{"¿La ruta apunta<br/>a la versión nueva<br/>y está viva?"}
  route -->|"sí"| commit["Se confirma: running"]
  route -->|"no, y es nueva"| failed["Se borra su contenedor: failed, con alerta"]
  route -->|"no, pero ya había funcionado"| stopped["Se borra su contenedor: stopped"]
  alert --> rec["Reconciliar contenedores y rutas con PostgreSQL"]
  commit --> rec
  failed --> rec
  stopped --> rec
```

**La reconciliación** se repite cada 30 segundos (`RECONCILE_INTERVAL_SECONDS`):

- Repone las rutas que falten. Si Caddy se reinicia, sus rutas vuelven en esa vuelta aunque haya un build en
  marcha.
- Arranca un contenedor que debería estar en marcha y está parado. Si lo han borrado a mano, no lo recrea: avisa.
- Retira contenedores de versiones antiguas.
- Despliega los push que quedaron pendientes.

Tres reglas evitan que haga daño:

- **No toca un proyecto que esté cambiando de versión.**
- **No borra lo que no reconoce.** Un contenedor de un proyecto que no está en PostgreSQL solo se avisa en el log.
  Si la base de datos apareciera vacía por un error de configuración, borrar «lo que sobra» se llevaría todas las
  apps.
- **No reescribe una ruta que ya es correcta.** Cada escritura recarga Caddy y corta los WebSockets.

**Prueba:** `crash.test.ts` mata el worker con `kill -9` antes de cambiar la ruta, entre el cambio y la
confirmación, justo después de confirmar, y durante un rollback. En cada caso comprueba qué versión queda y que se
puede volver a desplegar.

**Parar el worker con orden:** al recibir la señal espera al trabajo en curso. El compose le da 2 minutos. Un build
más largo se corta, y queda como fallido. Tampoco espera si PostgreSQL o Redis se han parado antes, como al reiniciar
el servidor: el trabajo los necesita, y no volverían hasta que el worker termine.

**Lo que no se recupera solo:**

- Si Docker se queda colgado sin responder, el worker espera con él hasta que alguien lo reinicie.
- Al borrar un proyecto, cada paso de la limpieza se repite durante medio minuto. Si PostgreSQL, Docker o Caddy tardan
  más en volver, lo que falte se queda. El log lo avisa en cada reconciliación y
  [se quita a mano](troubleshooting.md#restos-de-un-proyecto-borrado).

## Webhooks de GitHub

`apps/api/src/routes/webhooks.ts`. La API comprueba la firma, aplica los filtros (rama, repositorio, deploy
automático activo, proyecto en marcha), encola y responde. No espera al deploy: GitHub da por fallida una entrega a
los 10 segundos.

- **Se construye el último commit de la rama, nunca el que dice el mensaje.** El identificador de la entrega no va
  firmado, así que alguien que capturase una podría repetirla. Así, lo más que consigue es volver a desplegar lo
  que ya hay.
- **Varios push seguidos acaban en un solo deploy más.** Si llega uno con un deploy en curso, el proyecto queda
  marcado, y al terminar se despliega una vez el código más reciente.
- **Una entrega que no se pudo encolar se puede reenviar** desde GitHub: se atiende como si fuera nueva. Las que ya
  se procesaron no hacen nada.

La firma, los límites y por qué el orden de las comprobaciones es ese están en
[security.md](security.md#webhooks-de-github).

## Rollback

Un rollback es un **deploy nuevo que reutiliza una imagen antigua**. No clona ni construye, y pasa por el mismo
cambio sin caída y la misma recuperación.

- Usa la imagen, el puerto y la ruta de salud con los que funcionó aquella versión, porque los del proyecto pueden
  haber cambiado.
- Usa las variables de ejecución **actuales**. Si se cambió un secreto porque se había filtrado, no vuelve el
  antiguo. Las variables de build son las que quedaron dentro de la imagen.
- **Pausa el deploy automático** en la misma transacción. Si no, el siguiente push desharía el rollback.
- Solo se ofrecen versiones que llegaron a funcionar y cuya imagen sigue en el servidor. Se conservan 3 por
  proyecto (`IMAGES_KEEP_PER_PROJECT`).
- **No deshace migraciones ni cambia los datos.** Si después de esa versión se ejecutó algún comando de release, el
  log lo avisa.

## Variables de entorno

Hay dos tipos. Las **de ejecución** llegan solo al contenedor. Las **de build** se usan al construir y son
públicas.

- La API las cifra al guardarlas y el worker las descifra al usarlas. Para construir, las pasa como
  `--build-arg NOMBRE` sin el valor, que va en el entorno del proceso: así no se ve en la lista de procesos.
- **Guardar no aplica nada.** Cada proyecto lleva un contador de cambios y cada deploy apunta el que usó. Si no
  coinciden, el panel dice que hay cambios sin aplicar. Es un contador y no un resumen de los valores, porque el
  resumen de un secreto corto se podría adivinar.
- **«Aplicar»** crea un deploy que reutiliza la imagen en marcha con las variables nuevas. Si cambiaron las de
  build, hace falta un deploy completo.
- El worker lee las variables y el contador en una sola consulta, para no mezclar valores de antes y de después de
  un cambio.

## Bases de datos gestionadas

Cada proyecto puede tener su PostgreSQL, con o sin `pgvector`: un contenedor propio, un volumen y una red interna
que solo comparte con la app. La dirección llega a la app como `DATABASE_URL`, o con el nombre que se elija.

**Por qué un contenedor por proyecto y no uno para todos.** Cada base de datos tiene su versión, sus límites y sus
copias, y el fallo de una no afecta a las demás. A cambio, cada una gasta su memoria (512 MB de tope por defecto).

**El worker la administra con `docker exec`**, por el socket local de PostgreSQL. No necesita estar en su red ni
guardar la contraseña del superusuario. Tiene una trampa: al cerrar la entrada de la orden, Docker corta también la
salida que falte. Por eso las órdenes que leen datos de la entrada dejan su resultado en un fichero temporal, que
se lee después (`apps/worker/src/docker-exec.ts`).

**Copias** (`apps/worker/src/db-backup.ts`). Se hacen con `pg_dump -Fc` y antes se mira que haya espacio. Después
se comprueba que el índice de la copia se puede leer y se guarda su sha256. Eso no prueba que se restaure bien:
para saberlo, hay que restaurarla. Se hace una al día, a las 03:00 (hora de `Europe/Madrid`, fija). Si el worker
estaba parado a esa hora, la recupera en la revisión de cada hora.

**Restaurar e importar** reemplazan todos los datos, así que van por pasos:

1. Copia previa obligatoria de lo que hay ahora.
2. Se comprueba el fichero y se calcula qué se va a cargar, **antes** de borrar nada.
3. Se vacía la base de datos en una transacción.
4. Se carga con el usuario de la app, en una sola transacción: o entra todo, o nada.
5. Si falla, se vuelve a cargar la copia previa. Si tampoco se puede, casi siempre es que Docker o la propia base de
   datos se están reiniciando: sigue ocupada y se repite cada minuto, hasta 5 veces. Agotadas, salta una alerta, el
   panel lo dice y no se retira ninguna copia hasta que se restaure una.

**Si el worker muere a mitad** (`apps/worker/src/db-recovery.ts`):

| Operación                  | Qué hace al volver                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Copia                      | La marca como fallida                                                                                                  |
| Restauración o importación | Si había empezado a vaciar, vuelve a cargar la copia previa, con esos mismos intentos. Si no, los datos están intactos |
| Actualización de versión   | Los datos siguen en su volumen. Hay que repetirla desde el panel                                                       |
| Cambio de contraseña       | Lo repite                                                                                                              |
| Creación                   | Queda fallida, con la opción de reintentar                                                                             |
| Borrado                    | Lo termina, o deja la base de datos como estaba                                                                        |

**Si falta el contenedor**, se crea otro sobre el mismo volumen, sin perder datos. **Si falta el volumen, los datos
se han perdido:** se crea una base de datos vacía, se avisa, y el panel pide restaurar una copia. Las copias
programadas de antes de la pérdida no se borran mientras tanto.

## Monitorización, logs y alertas

Solo el worker habla con Docker. Deja las lecturas en Redis y la API las lee de ahí. Estas lecturas no pasan por
las colas: un build largo no congela las métricas ni los logs.

| Qué                                 | Cada cuánto | Detalle                                                                                    |
| ----------------------------------- | ----------- | ------------------------------------------------------------------------------------------ |
| CPU y memoria de las apps           | 10 s        | Se guarda una hora. Una vuelta no empieza si la anterior no ha terminado                   |
| Todos los contenedores del servidor | 15 s        | Hasta 200, con una lista cerrada de campos                                                 |
| Estado de las bases de datos        | 60 s        | Tamaño y conexiones                                                                        |
| Disco que ocupa Docker              | 10 min      | Es una consulta cara                                                                       |
| Logs de una app                     | En directo  | Solo mientras alguien los mira. Hasta 100 líneas por segundo, y dice cuántas se ha saltado |

**Caídas.** El worker escucha los eventos de Docker, y solo avisa si ese deploy sigue `running` en PostgreSQL. Como
cambia el estado **antes** de retirar un contenedor, lo que retira él mismo nunca parece una caída.

**Alertas a Discord:** deploy fallido, contenedor caído, reinicios repetidos (3 en 10 minutos), base de datos
caída, copia fallida y la de prueba. Entre dos iguales del mismo proyecto pasan 15 minutos como mínimo. Si Discord
no responde, el deploy no falla: la alerta queda en el historial como no enviada.

## Redes

```mermaid
flowchart TB
  internet(["Internet"])
  subgraph control["lp-control: red de control"]
    caddy["Caddy"]
    api["API"]
    web["Panel"]
    worker["Worker"]
  end
  subgraph data["lp-data: interna"]
    pg[("PostgreSQL")]
    redis[("Redis")]
  end
  subgraph appnet["lp-…: una por proyecto"]
    app["Tu app"]
  end
  subgraph dbnet["ld-…: una por base de datos, interna"]
    db[("PostgreSQL de la app")]
  end
  internet -->|"443"| caddy
  caddy --> api
  caddy --> web
  worker -->|"Admin API"| caddy
  api --> pg
  api --> redis
  worker --> pg
  worker --> redis
  caddy --> app
  app --> db
```

| Red                      | Rango                      | Quién está                                        | Salida a Internet |
| ------------------------ | -------------------------- | ------------------------------------------------- | ----------------- |
| `lp-control`             | `10.201.0.0/24`            | Caddy (siempre `10.201.0.2`), API, panel y worker | Sí                |
| `lp-data`                | La elige Docker            | PostgreSQL y Redis de Launchpad, API y worker     | No                |
| `lp-<id>`                | Una /24 de `10.202.0.0/16` | La app de un proyecto y Caddy                     | Sí                |
| `ld-<id>`                | Una /24 de `10.203.0.0/16` | Una base de datos gestionada y su app. Caddy no   | No                |
| `launchpad-ext-<nombre>` | Una /24 de `10.204.0.0/16` | Un servicio externo y Caddy (siempre la `.2`)     | No                |

- **Los rangos y los nombres de las interfaces son fijos** para poder escribir reglas de cortafuegos: `lp-*` son
  apps y `ld-*`, sus bases de datos. Los rangos de las apps, las bases de datos y las rutas externas se pueden
  cambiar si chocan con los de tu servidor.
- **Una red interna de Docker sigue teniendo una IP del servidor**, y por ella un contenedor puede llegar a sus
  servicios. Las `ld-*` se crean con `gateway_mode_ipv4=isolated`, que no la asigna. Por eso hace falta Docker 28.
- **Las IP dinámicas de `lp-control` salen de la mitad alta del rango.** Si no, otro contenedor que arrancase antes
  podría quedarse con la IP fija de Caddy, y nada funcionaría.
- **Docker Desktop no aplica el aislamiento entre redes.** Sirve para desarrollar, no para comprobarlo.

Qué puede alcanzar una app y qué cortan las reglas del cortafuegos está en
[security.md](security.md#redes-y-cortafuegos).

## Rutas externas

Publican en un subdominio un servicio del servidor que **no** despliega Launchpad. Caddy pone el HTTPS y lo reenvía
por una red dedicada a ese servicio (`apps/worker/src/external-routes.ts`).

- El servicio se une a la red `launchpad-ext-<nombre>` desde su propio compose. Launchpad nunca borra esa red,
  porque no es solo suya.
- Caddy tiene siempre la misma IP en ella, para que el servicio pueda confiar en sus cabeceras y en las de nadie
  más.
- El destino tiene que existir en esa red y **en ninguna otra** en la que esté Caddy. Si no, un nombre como `api`
  publicaría la propia API de Launchpad.
- Un subdominio es de un proyecto o de una ruta externa, nunca de los dos. La API toma un cerrojo en PostgreSQL al
  asignarlo.
- Una ruta solo se quita de Caddy si consta que alguien la borró. Una base de datos vacía por error no deja sin
  servicio lo que ya estaba publicado.

## Caddy

`infra/caddy/`. La configuración base (panel, página 404 y HTTPS) sale de una plantilla al arrancar, y el worker
añade las rutas de los proyectos por la Admin API.

| Modo         | Escucha                              | Certificado                                                       |
| ------------ | ------------------------------------ | ----------------------------------------------------------------- |
| `local`      | El puerto 80, sin HTTPS              | Ninguno                                                           |
| `staging`    | `LP_HTTPS_PORT`, 443 si no se cambia | Comodín de pruebas de Let's Encrypt. El navegador no se fía de él |
| `production` | `LP_HTTPS_PORT`, 443 si no se cambia | Comodín de Let's Encrypt                                          |

`staging` y `production` solo se diferencian en la autoridad que firma, y un test lo comprueba. Así se prueba todo
sin gastar los límites de Let's Encrypt. En esos dos modos el puerto 80 no se publica ni redirige.

**Un fallo que costó encontrar:** el binario oficial de Caddy lleva una capacidad de fichero para abrir puertos
bajos. Con `CapDrop: ALL`, el núcleo puede negarse a ejecutar un programa que pide una capacidad que no va a tener,
y el contenedor no arranca. Depende de la versión de la imagen, así que en un sitio funcionaba y en otro no. Las
imágenes de Launchpad y las de tus webs usan un Caddy sin ella, y `template-caps.test.ts` construye una web sobre
el peor caso y exige que responda.

## Limpieza de imágenes

Cada deploy deja una imagen. Cada hora, el worker borra las que ya no hacen falta (`apps/worker/src/image-gc.ts`).
Va con el mismo cerrojo que los deploys, así que no coincide con uno.

- **Se conservan** las de los deploys en curso y en marcha, y las 3 últimas distintas de cada proyecto.
- **Solo se borran imágenes con la etiqueta que pone Launchpad**, y nunca a la fuerza: si un contenedor usa una,
  Docker se niega.
- La caché de los builds no se toca por defecto, porque es común a todo el servidor. Se activa con
  `BUILD_CACHE_MAX_AGE_HOURS`.

## Cómo se prueba

Los tests de integración usan PostgreSQL, Redis, Docker y Caddy de verdad. Aquí casi todos los fallos están en cómo
se comportan esos programas, y una simulación los esconde.

| Afirmación                                                             | Dónde se comprueba                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------- |
| Al cambiar de versión con tráfico continuo no falla ninguna petición   | `apps/worker/test/runtime.test.ts`, `rollback.test.ts`      |
| Matar el worker en mitad de un cambio de versión no deja nada a medias | `apps/worker/test/crash.test.ts`, `recovery.test.ts`        |
| Una app no llega a otra, a Launchpad ni a la Admin API                 | `apps/worker/test/isolation.test.ts` (en Linux)             |
| Una copia se restaura, y un fallo devuelve los datos anteriores        | `apps/worker/test/db-backup.test.ts`, `db-recovery.test.ts` |
| Una firma falsa y un proyecto que no existe no se distinguen           | `apps/api/test/webhooks.test.ts`                            |
| La instalación completa funciona, incluida una caída del worker        | `e2e/instalacion.mjs`                                       |
| El panel se puede usar, con teclado y en móvil, y dice qué ha fallado  | `apps/web/e2e/` (en un navegador, con la API simulada)      |

El CI los ejecuta en x64 y en ARM64, salvo los del panel, que solo pasa en x64. Cómo lanzarlos está en
[development.md](development.md).

## Qué haría falta para crecer

Launchpad está hecho para un servidor y una persona. Con más, esto es lo que se rompe primero:

| Si hubiera…       | Haría falta                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| Dos workers       | Un cerrojo distribuido en lugar del de memoria, y repartir los proyectos entre ellos                          |
| Dos API           | Los límites de peticiones en Redis, porque ahora cada una contaría por su lado                                |
| Varios servidores | Un registro de imágenes, porque ahora solo están en el servidor que las construye, y rutas en más de un Caddy |
| Varios usuarios   | Permisos por proyecto y aislar los builds, que hoy comparten la red por defecto de Docker                     |
