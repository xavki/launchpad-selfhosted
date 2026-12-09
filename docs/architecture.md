# Arquitectura

## Piezas

```
                 Internet (80/443)                      127.0.0.1 (solo en la VM)
                        │
              ┌─────────▼──────────┐   Admin API (10.201.0.2:2019)   ┌──────────┐
              │  Caddy (Launchpad) │◄────────────────────────────────│  worker  │──► docker.sock
              │  red lp-control    │                                 │ (BullMQ) │    (solo el worker)
              └──┬──────┬──────┬───┘                                 └────▲─────┘
   launchpad.<d> │      │      │ <sub>.<d>                                │ cola (Redis)
         ┌───────▼─┐  ┌─▼──────▼─────┐                               ┌────┴─────┐
         │ API/web │  │ lp-<proyecto>│  (una red bridge por proyecto) │   API    │──► Postgres
         └─────────┘  │  lp-app-<id> │                               │(Fastify) │
                      └──────────────┘                               └──────────┘
```

- **API (Fastify):** autenticación, CRUD de proyectos y deploys. **Nunca** toca Docker ni Caddy: solo
  escribe en Postgres y encola trabajos.
- **Worker (BullMQ, concurrencia 1, un solo proceso):** el **único escritor** de Docker y de Caddy.
  Hace los deploys (clonar, construir, arrancar, cambiar la ruta), parar, arrancar, limpiar y
  sincronizar, y cada `RECONCILE_INTERVAL_SECONDS` reconcilia el estado.
- **Caddy:** proxy inverso con HTTPS. Su configuración base (panel, 404 y TLS) sale de una plantilla.
  Las rutas de los proyectos las crea el worker por la Admin API.
- **Postgres:** fuente de verdad. **Redis:** cola de BullMQ y streams de logs en directo.

## Por qué una sola cola y un solo escritor

Deploys, parar, arrancar, limpiar y sincronizar van por la misma cola, con concurrencia 1, y los
procesa el único proceso que tiene el socket de Docker y la Admin API de Caddy. Así nunca hay dos
operaciones simultáneas sobre los contenedores o las rutas de un proyecto: el orden lo da la cola. El
precio es que un `parar` espera a que termine un build en curso, aceptable para uso personal.

**Supuesto explícito:** hay **un** proceso worker. La reconciliación periódica comparte un cerrojo en
memoria con los jobs (`apps/worker/src/lock.ts`). Con dos workers ese cerrojo no bastaría y haría
falta uno distribuido.

## Estados de un deploy

```
queued → building → starting → running → stopped
   └────────┴──────────┴────────────► failed
```

| Estado      | Significado                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `queued`    | En la cola.                                                                                                               |
| `building`  | Clonando y construyendo la imagen.                                                                                        |
| `starting`  | Contenedor nuevo arrancado, esperando su healthcheck. La versión anterior sigue sirviendo.                                |
| `running`   | Recibe el tráfico. **Como mucho uno por proyecto** (índice único parcial).                                                |
| `stopped`   | Estuvo en marcha y ya no (la sustituyó otra versión o se paró el proyecto). Su imagen se conserva.                        |
| `failed`    | Falló en algún paso; la versión anterior, si la había, no se tocó.                                                        |
| `built`     | Solo deploys de la Fase 2: imagen construida que nunca se ejecutó.                                                        |
| `discarded` | Push que el worker descartó a propósito (proyecto parado o deploy automático pausado). No es un fallo y no genera alerta. |

`queued`, `building` y `starting` son "activos": la BD impide dos a la vez por proyecto, también con
peticiones simultáneas.

El estado del **proyecto** no se guarda. Se deduce: está _en marcha_ si tiene un deploy `running`,
_detenido_ si tiene alguno `stopped` y ninguno `running`, y _sin desplegar_ en otro caso.

## Cambio de versión (sin caída)

`apps/worker/src/runtime.ts` → `startRelease()`:

1. Red del proyecto (`lp-<12 hex>`, una /24 de `APP_SUBNET_POOL`). Caddy se conecta a ella.
2. Imagen: se rechaza si su `USER` es root (`""`, `root`, `0`, `root:root`, `0:0`...).
3. Contenedor nuevo `lp-app-<deployId>` (especificación endurecida, ver `docs/security.md`).
   **La versión anterior sigue sirviendo.**
4. Espera de disponibilidad (`apps/worker/src/health.ts`). Además se comprueba siempre que el
   contenedor sigue vivo y **no se ha reiniciado**: la política de reinicio podría ocultar un bucle
   de caídas.
5. Segunda comprobación de root con `docker top`: el uid **real** de los procesos.
6. **Cambio de ruta en Caddy** (`PATCH /id/lp-project-<id>`), que es atómico.
7. **Transacción en Postgres:** viejo → `stopped` y nuevo → `running` (primero el viejo, por el índice).
8. Drenaje (`DRAIN_SECONDS`) y parada del contenedor viejo. La imagen se conserva para el rollback.

Si algo falla en los pasos 2 a 5, se borra el contenedor nuevo y **la versión anterior queda intacta**.

### Comprobaciones de salud

| Tipo         | Cuándo                                         | Qué demuestra                                                                                                                                 |
| ------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `generated`  | Imágenes generadas por Launchpad (obligatorio) | **Disponibilidad**: `wget` a `healthcheckPath` dentro del contenedor, con 2xx/3xx (forma exec, sin shell).                                    |
| `image`      | Dockerfile propio con `HEALTHCHECK`            | **Disponibilidad** según el comando del repo (con ritmo de 1 s durante el arranque).                                                          |
| `http-probe` | Dockerfile propio sin `HEALTHCHECK`            | **Disponibilidad**: un contenedor efímero en la red del proyecto hace una petición HTTP; vale cualquier respuesta HTTP.                       |
| `liveness`   | Solo si la sonda no puede ejecutarse           | **Solo supervivencia**: el proceso sigue vivo N s sin reiniciarse. **No** demuestra que atienda peticiones. Se avisa en el log y en el panel. |

### Limitaciones (no es una garantía absoluta)

- **WebSockets, SSE y peticiones largas.** Cualquier cambio de configuración de Caddy (el de cualquier
  proyecto) recarga su configuración. Según la documentación de Caddy, las conexiones _hijacked_
  (WebSockets) se cierran en cada recarga si no se configura `stream_close_delay`, y no lo
  configuramos. Las peticiones HTTP normales en curso terminan con la configuración anterior
  (`grace_period` 30 s). Además, al parar el contenedor viejo (tras `DRAIN_SECONDS` y un SIGTERM con
  10 s de margen) se cortan sus conexiones largas (SSE, descargas, WebSockets).
  **Los clientes de WebSockets y SSE deben reconectar.** Este cierre en las recargas está
  documentado por Caddy, pero no lo he medido con un WebSocket real.
- **Estado en memoria o en disco del contenedor.** Durante unos segundos conviven dos versiones. Una
  app que guarde estado local (sesiones en memoria, ficheros) puede comportarse de forma
  inconsistente; además, ese estado se pierde con cada deploy.
- **Migraciones de BD de la app.** Si la v2 cambia el esquema de forma incompatible con la v1, la v1
  puede fallar durante la coexistencia. Es responsabilidad de la app (migraciones compatibles hacia atrás).
- **Recursos:** durante el cambio hay dos contenedores, con el doble de RAM y CPU de ese proyecto.

## Recuperación y reconciliación

`apps/worker/src/reconcile.ts`.

- **`recoverStarting()`**: deploys que se quedaron en `starting`. Se ejecuta al arrancar el worker y en
  cada tick con el cerrojo libre, es decir, cuando no hay ningún job vivo.
  - Si la ruta de Caddy **ya apunta** al contenedor nuevo y está vivo, se completa la transacción y se
    para el viejo. El worker murió entre los pasos 6 y 7, o la BD no respondió.
  - Si no, el contenedor nuevo se borra y el deploy queda `failed`. Si era un `start` de una versión
    que ya había funcionado, vuelve a `stopped`.
- **`reconcileAll()`**: para cada proyecto, ajusta la ruta de Caddy y el contenedor a lo que dice la BD.
  - Restaura las rutas si Caddy se reinició, porque su configuración vive en memoria.
  - Arranca de nuevo un contenedor `running` que esté parado.
  - Retira los contenedores de versiones viejas.
  - Mueve la ruta si cambió el subdominio.
  - **Nunca toca un proyecto con un deploy `starting`**, así que no puede revertir un cambio en curso.
  - **No borra recursos de proyectos que no estén en la BD**: solo avisa. Si la BD apareciera vacía por
    un error de configuración, no se llevaría por delante las apps. Ese borrado lo hace solo el job
    `cleanup`, encolado al borrar un proyecto.
  - Compara las rutas con JSON canónico y solo escribe en Caddy si hay diferencias. Como cada escritura
    recarga Caddy, reescribir rutas idénticas cada 30 s cortaría los WebSockets sin motivo.

Todas las operaciones son **idempotentes**. Un job duplicado o repetido no rompe nada: el paso
`queued → building` es condicional; parar y arrancar comprueban el estado; limpiar borra solo lo que existe.

## Webhooks de GitHub (Fase 4)

`POST /api/webhooks/github/:projectId` (`apps/api/src/routes/webhooks.ts`), sin sesión. Va en un plugin
aparte, con su propio parser (el cuerpo llega como `Buffer`) y un límite de 5 MB.

1. **Proyecto y secreto.** Si el proyecto no existe o no tiene webhook, se usa un secreto **ficticio** y
   se descifra un valor ficticio. Así la respuesta (401) es idéntica y tarda lo mismo.
2. **Firma** `X-Hub-Signature-256`: HMAC-SHA256 de los **bytes** recibidos, comparada en tiempo constante.
3. **Límites, separados:**
   - firma inválida → cuenta por IP;
   - firma válida → cuenta por proyecto (60/min).

   Una avalancha de peticiones mal firmadas no bloquea las entregas legítimas, ni siquiera desde la
   misma IP (GitHub comparte IPs entre clientes).

4. **GUID** `X-GitHub-Delivery` en `webhook_delivery`: un reenvío de GitHub (mismo GUID) no hace nada.
5. **Filtros:** `ref` = `refs/heads/<rama>` exacto, el mismo repositorio, sin borrado de rama, con el
   deploy automático activo y el proyecto no parado.
6. **Deploy** `trigger=webhook` a la cola. La respuesta tarda milisegundos (GitHub exige menos de 10 s).

**Se construye el HEAD de la rama en el momento del build, nunca el `after` del payload.** El GUID no va
firmado: quien capture una entrega puede reenviarla con otro GUID. Lo más que consigue es un redeploy de
lo que ya hay en la rama; nunca volver a código antiguo. El `after` se guarda (`webhook_after_sha`)
solo como información.

**Pushes durante un deploy:** el índice único impide un segundo deploy activo. La API marca
`project.redeploy_requested` y reintenta una vez, por si el deploy terminó justo entre medias. El
worker, al terminar cada deploy, lo consume y encola **un** deploy más; el tick de reconciliación hace
de red de seguridad. Varios pushes seguidos acaban en un solo deploy del HEAD más reciente.

## Rollback (Fase 4)

`POST /api/deployments/:id/rollback`. Solo admite versiones que estuvieron en marcha (`running_at`),
que tienen imagen y que no son la actual.

- Crea un deploy **nuevo** (`trigger=rollback`, `source_deployment_id`) con la imagen, el puerto, el
  tipo detectado y la ruta del healthcheck **de la versión de origen**. Esos tres datos se guardan en
  cada deploy precisamente para esto: los del proyecto pueden haber cambiado desde entonces.
- En la misma transacción **pausa el deploy automático y descarta el push pendiente**. Si no, el
  siguiente push (o el deploy agrupado) desharía el rollback. El panel avisa y permite reanudarlo.
- El worker no clona ni construye. Comprueba que la imagen existe y que su etiqueta `launchpad.project`
  es este proyecto (la API no tiene acceso a Docker). Después usa el mismo cambio sin caída que un
  deploy, con la misma recuperación ante caídas (probada con `kill -9`).
- Las imágenes antiguas las borra la limpieza automática (Fase 8b, sección siguiente), que conserva los
  destinos de rollback más recientes. Una versión cuya imagen se borró queda marcada (`image_removed_at`):
  el panel deja de ofrecer el rollback y la API lo rechaza (`422 IMAGE_REMOVED`).

## Limpieza de imágenes (Fase 8b)

Cada build deja una imagen `launchpad/<projectId>:<deployId>` (y otra `-release` si hay release command).
Sin limpieza, el disco de la VM se llena poco a poco. El worker la hace como mucho **una vez por hora**,
dentro de la vuelta de reconciliación y con su mismo cerrojo: nunca a la vez que un deploy o un rollback.
Código: `apps/worker/src/image-gc.ts`; las reglas son una función pura (`planImageCleanup`) con tests
unitarios, y la parte con Docker tiene su test de integración.

**Qué se conserva.** Una imagen se conserva si **cualquier** deploy la protege (el rollback y «Aplicar
variables» copian el `image_tag` de su origen, así que varias filas comparten imagen):

- la de cada deploy en curso o en marcha (`queued`, `building`, `starting`, `running`), y la imagen de
  release de los que están a medias;
- por proyecto, las `IMAGES_KEEP_PER_PROJECT` (3 por defecto) imágenes **distintas** más recientes entre
  las versiones paradas, en el mismo orden que usa «Arrancar» (`stopped_at DESC NULLS LAST`): la versión
  que arrancaría es siempre la primera.

**Qué se borra.** Todo lo demás con la etiqueta `launchpad.project`: versiones fallidas o antiguas,
imágenes de release ya usadas e imágenes de proyectos borrados (antes quedaban huérfanas).

**Por qué es seguro.**

- Solo se listan imágenes con la etiqueta `launchpad.project`. Caddy, la sonda, Postgres y las imágenes de
  otros servicios de la VM quedan fuera por construcción (hay un test con una imagen `launchpad/*` sin la
  etiqueta).
- Se borra **por tag y sin `force`**. Si otra etiqueta comparte la imagen, Docker solo quita esa; si un
  contenedor la usa, Docker se niega (409) y se reintenta en la vuelta siguiente.
- Justo antes de borrar cada tag se vuelve a comprobar en la BD que ningún deploy activo lo usa: cubre un
  rollback encolado por la API entre el cálculo y el borrado. Queda una ventana mínima (la API lee el
  origen antes de esa comprobación e inserta después): en ese caso el rollback falla con un mensaje claro
  («La imagen … ya no existe en Docker»), sin tocar la versión en marcha.

**Caché de BuildKit.** `docker buildx prune --filter until=<h>h` solo si `BUILD_CACHE_MAX_AGE_HOURS > 0`.
Va desactivada por defecto porque la caché es **común a todo el host**: en la VM la usan también otros
servicios que construyen allí (app-externa).

## Variables de entorno (Fase 5)

```
panel ──PUT /env/:name──▶ API: valida (Zod + reservados), cifra con AES-256-GCM
                              AAD = env-var:<proyecto>:<ámbito>:<nombre>
                              y, en la MISMA transacción, contador del ámbito +1
                                   │
                                   ▼  project_env_var (solo cifrado)
worker, deploy ─▶ carga y descifra TODAS al reclamar el deploy (falla antes de clonar si alguna no se descifra)
                 ├─ build   → `--build-arg NOMBRE`, valor en el entorno del proceso docker
                 ├─ runtime → Env del contenedor (startRelease vuelve a leerlas, las ACTUALES)
                 └─ todas   → el LogSink oculta sus valores en el log del deploy
```

- **Dónde se descifran:** solo en el worker, en el momento de usarlas. La API cifra y nunca devuelve un
  valor runtime. Las de build sí las devuelve (son públicas).
- **Guardar no aplica nada.** El proyecto tiene un contador por ámbito (`env_runtime_version`,
  `env_build_version`) y cada deploy guarda los que usó. Si no coinciden con los de la versión en marcha,
  el panel muestra «cambios sin aplicar». Son contadores y no hashes de los valores: no revelan nada (un
  hash de un secreto corto se podría adivinar por fuerza bruta). El worker lee variables y contadores
  en **una sola consulta**, así que nunca mezcla las variables de antes de un cambio con el contador de
  después.
- **«Aplicar»** (`POST /api/projects/:id/env/apply`, `trigger=env`): un deploy nuevo que reutiliza la
  imagen en marcha, por el mismo camino que el rollback (sin clonar, comprobando la etiqueta de la
  imagen, cambio sin caída). A diferencia del rollback, **no pausa el deploy automático**. Solo cambia las
  variables runtime. Si cambiaron las de build, hace falta un deploy nuevo, porque van grabadas en la
  imagen.
- **Rollback y «Arrancar»:** la imagen antigua arranca con las variables runtime **actuales** del proyecto,
  así que un secreto rotado por una filtración no vuelve. Las de build son las que quedaron en esa
  imagen: el rollback copia su `env_build_version`.

## Repos privados (Fase 5b)

El token de GitHub de un proyecto se guarda cifrado (`project.repo_token_enc`). El worker lo descifra en
`runSteps`, justo antes de clonar, y se lo pasa a `cloneRepo`, que lanza git con `gitAuthEnv(token)`: el
entorno mínimo de siempre más la cabecera `Authorization` para `https://github.com/` por `GIT_CONFIG_COUNT`.
El resto del pipeline no cambia: el rollback y «Aplicar» no clonan, así que no usan el token. Detalles de
seguridad en `docs/security.md`.

## Servicios del servidor (Fase 6b)

```
Docker ──(ps, inspect → toServiceInfo, stats, info, system df, logs con activación)──▶ worker ──▶ Redis ──▶ API ──▶ panel
```

- **Cada 15 s:** lista de todos los contenedores (como mucho 200), `inspect` filtrado por la lista blanca y
  `stats` de los que están en marcha, con un límite de concurrencia. Más la información del host. Se guarda una
  instantánea en Redis (2 min de vida). Nunca se solapa con la vuelta anterior.
- **Cada 10 min:** disco por contenedor (`docker ps --size`) y de Docker (`docker system df`). Es caro, así que va
  aparte y tampoco se solapa.
- **Logs de contenedores ajenos y de la plataforma:** el mismo mecanismo bajo demanda que los logs de las apps
  (clave de interés, seguimiento cada 2 s, deduplicación), pero solo si hay una fila en `service_log_optin` y sin
  ocultación.
- Detalles de seguridad (qué campos salen y cuáles no) en `docs/security.md`.

## PostgreSQL gestionado (Fase 7)

```
 red de la app lp-<12hex> (con salida)        red de la BD ld-<12hex> (INTERNA)
 ┌────────────┐   ┌───────────────┐           ┌───────────────┐   ┌──────────────────┐
 │ Caddy      │──▶│ lp-app-<dep>  │───────────│ lp-app-<dep>  │──▶│ lp-db-<projectId>│── volumen lp-dbdata-<id>
 └────────────┘   └───────────────┘  (misma   └───────────────┘   └──────────────────┘
                                      app, dos redes)
 worker ── docker exec (socket) ──▶ lp-db-…  (pg_dump, pg_restore, psql: sin camino de red)
```

- **Fuente de verdad:** `managed_database` (una por proyecto), con su estado (`creating`, `ready`, `failed`,
  `deleting`) y la operación en curso (`backup`, `restore`, `import`, `upgrade`, `rotate`). La API
  guarda la intención y encola; el worker hace el trabajo.
- **Cola `db` aparte:** una copia larga no bloquea los deploys. El **cerrojo por proyecto** (`KeyedLock`) evita
  que una operación, la limpieza de un proyecto borrado y la reconciliación de esa BD se pisen.
- **La app:** `startRelease` crea el contenedor en la red de la app, lo conecta también a la red de la BD de su
  proyecto antes de arrancarlo y le pasa la URL como una variable runtime más.
  - La URL se inyecta desde que la BD está **lista**: es entonces cuando el worker sube el contador de «cambios
    sin aplicar».
- **Reconciliación:** una BD `ready` sin operación debe tener su contenedor en marcha. Si falta, se recrea sobre
  el mismo volumen.
- **Copias:** `BACKUPS_DIR` (el worker escribe y la API lee para descargar) e `IMPORTS_DIR` (la API escribe y el
  worker lee y borra). En desarrollo son directorios temporales de la máquina; en producción, volúmenes.
- **Versión mayor:** se cambia a mano con copia, BD nueva e importación (`docs/deploy.md`). La menor, desde el
  panel.

## Monitorización y alertas (Fase 6)

```
Docker ──(stats, logs --follow, events)──▶ worker ──▶ Redis ──▶ API (JSON / SSE) ──▶ panel
                                              └──▶ Discord (alertas, y su historial en Postgres)
```

Solo el worker habla con Docker; la API sigue sin socket y lee lo que el worker deja en Redis. Estas
lecturas **no van por la cola** del worker: un build largo no congela las métricas, los logs ni las alertas.

- **Métricas:** cada 10 s, `docker stats` (una muestra) e `inspect` de cada app en marcha.
  - Se guarda la última muestra y una serie de 1 hora por proyecto, con caducidad.
  - Se leen **en paralelo con un límite** (`METRICS_CONCURRENCY`, 4 por defecto): `stats` sin stream tarda
    ~1-2 s por contenedor, y en serie se pasaría del intervalo con muchas apps.
  - Una vuelta nunca se solapa con la anterior: si sigue en curso, la nueva se salta.
  - CPU y memoria se calculan como `docker stats`: 100 % = un núcleo, y la memoria sin la caché de ficheros.
- **Logs de la app en vivo, bajo demanda:**
  - Mientras el visor está abierto, la API renueva una clave `app-logs:want:<deployId>` que caduca a los 30 s.
  - Cada 2 s el worker mira qué claves hay: sigue (`logs --follow`, con las últimas 200 líneas) los
    contenedores que alguien mira y suelta los demás.
  - Cada línea: sin códigos de control → valores de las variables del proyecto ocultos → truncada.
  - Freno de volumen: 100 líneas por segundo, con aviso de las omitidas. El stream tiene un tope de 2000
    entradas y caduca.
  - Si la versión cambia, el SSE termina y el panel se reconecta a la nueva.
- **Caídas** (`docker events`: `die`, `oom`, `health_status`, filtrados por las etiquetas de Launchpad y el
  nombre esperado):
  - Solo se avisa si el deploy sigue `running` en la BD. El worker cambia la BD **antes** de retirar un
    contenedor (cambio de versión, rollback, «Aplicar», parar), así que lo que retira él nunca genera
    alertas. Un contenedor nuevo que no llega a arrancar está en `starting`: eso es un «deploy fallido».
  - **OOM:** Docker emite `oom` antes de `die`. Se recuerda unos segundos porque, al reiniciar el
    contenedor, `State.OOMKilled` vuelve a `false` enseguida. La alerta y el panel dicen «Sin memoria:
    superó su límite de X MB».
  - **Bucle de reinicios:** 3 caídas en 10 minutos. Como respaldo, se usa también el `RestartCount` del
    muestreo, por si se pierden eventos durante una reconexión.
- **Alertas:** `deploy_failed`, `container_down`, `restart_loop` y `test`.
  - Se guardan en `alert` 30 días.
  - Espera mínima de 15 minutos por proyecto y tipo, y se procesan de una en una para que dos avisos
    simultáneos no se la salten.
  - Se pueden silenciar por proyecto (`alerts_enabled`).
  - El envío a Discord tiene timeout y un reintento. Un fallo de Discord nunca cambia el resultado de un
    deploy.

## Redes y direcciones

| Red                      | Rango                  | Quién                                                                  |
| ------------------------ | ---------------------- | ---------------------------------------------------------------------- |
| `lp-control`             | `10.201.0.0/24`        | Caddy (10.201.0.2, `gw_priority` 100). En producción, API y worker.    |
| `lp-<proyecto>`          | /24 de `10.202.0.0/16` | El contenedor de la app (y la sonda) + Caddy.                          |
| datos                    | aparte                 | Postgres y Redis de Launchpad. Ninguna app.                            |
| `ld-<proyecto>`          | /24 de `10.203.0.0/16` | La BD gestionada y las apps de su proyecto. Ni Caddy.                  |
| `launchpad-ext-<nombre>` | /24 de `10.204.0.0/16` | Caddy (siempre la `.2`) y el servicio externo de destino. Ninguna app. |

- **Admin API de Caddy:** escucha **solo** en `10.201.0.2:2019`. En las redes de las apps, Caddy
  tiene otra IP en la que no escucha nada en el 2019.
- **Solo en desarrollo:** el contenedor `caddy-admin` reenvía `127.0.0.1:2019` a la Admin API. Docker
  Desktop no reenvía de forma fiable un puerto publicado a la IP de control de un contenedor con varias
  redes: tras reiniciarlo, el puerto acabó apuntando a la IP de una red de proyecto (comprobado). En
  Linux (dind), con `gw_priority`, sí es fiable.

## Rutas externas

Un subdominio de Launchpad (`<sub>.<BASE_DOMAIN>`) que lleva a un servicio de la VM que **no** despliega
Launchpad: el caso real es el proxy de app-externa. Caddy termina el TLS con el certificado comodín y reenvía
en HTTP por una red Docker **dedicada** a ese servicio.

- **Panel → API → BD → worker.** La API solo escribe `external_route` (y su auditoría) y encola un job.
  El worker crea la red, conecta Caddy y escribe la ruta (`@id` `lp-external-<uuid>`). La reconciliación
  periódica hace lo mismo cada 30 s, así que el job es solo para no esperar.
- **Red `launchpad-ext-<nombre>`:**
  - interna y sin IP en el bridge del host (`gateway_mode_ipv4=isolated`);
  - subred elegida por el worker la primera vez y **guardada** en `external_network`;
  - Caddy siempre en la `.2`; las IPs dinámicas, en `.128-.255`.

  Así el servicio de destino puede fijar esa IP como proxy de confianza. El destino se une a la red
  declarándola `external: true` en su compose; por eso el worker **nunca** la borra: si no quedan rutas,
  solo desconecta a Caddy.

- **El destino** se valida contra el DNS que ve Caddy: tiene que existir en la red de la ruta y en
  **ninguna** otra red de Caddy (`lp-control`, las de los proyectos). Si no, un nombre como `api` pondría
  la API de Launchpad en un host público.
- **Estados:**
  - destino aún no conectado → la ruta no se crea; si ya existía, se mantiene, porque borrarla y volver a
    crearla son dos recargas de Caddy;
  - destino ambiguo, subdominio de un proyecto o datos inválidos → la ruta se quita.

  El estado se ve en el panel.

- **Borrado:** la auditoría guarda el id de la ruta. El worker solo quita de Caddy una ruta externa que
  ya no está en la BD si hay un registro `deleted` con ese id. El borrado no depende de la cola, y una
  BD vacía por error no deja a app-externa sin ruta.
- **Subdominios exclusivos:** un subdominio es de un proyecto o de una ruta externa. Las altas y los
  cambios de ambos toman un cerrojo de transacción (`pg_advisory_xact_lock`) y comprueban la otra tabla.
  Las rutas externas pueden usar los reservados por entorno (`RESERVED_SUBDOMAINS`, p. ej. `app-externa`), que
  impiden a un **proyecto** quedárselos, pero nunca los de la plataforma.
- **Conexiones largas:** cada recarga de Caddy (un deploy, un cambio de ruta) corta las conexiones SSE y
  WebSocket en curso, también las de app-externa. Sus clientes se reconectan solos. La reconciliación no
  reescribe una ruta igual (comparación canónica), y un test comprueba que dos vueltas seguidas no
  escriben nada.
- **`flush_interval: -1`:** sin búfer, para el SSE de app-externa. Medido: Caddy 2.11.9 ya entrega en el acto
  una respuesta en trozos sin `Content-Length`, incluso sin esta opción. Se mantiene para no depender
  de ese valor por defecto, y un test fija el JSON de la ruta.

## Configuración de Caddy

`infra/caddy/`:

- `Dockerfile`: Caddy v2.11.9 + `caddy-dns/cloudflare` v0.2.4, usuario sin privilegios y sin
  capacidades en el binario.
- `generate-templates.mjs`: genera las tres plantillas.
- `templates/{local,staging,production}.json`.
- `entrypoint.sh`: valida el entorno y rellena la plantilla del modo elegido.

| Modo         | Escucha                            | TLS                                                                         |
| ------------ | ---------------------------------- | --------------------------------------------------------------------------- |
| `local`      | `:80`                              | Sin TLS (desarrollo con `*.localhost`).                                     |
| `staging`    | `:LP_HTTPS_PORT` (443 por defecto) | Comodín `*.<dominio>` de **Let's Encrypt staging** por DNS-01 (Cloudflare). |
| `production` | `:LP_HTTPS_PORT` (443 por defecto) | Comodín `*.<dominio>` de **Let's Encrypt producción** por DNS-01.           |

Sin redirección automática en el `:80`: DNS-01 no la necesita y, si `LP_HTTPS_PORT` no es el 443
porque ya lo usa otro servicio de la VM (Fase 8a: el Caddy de app-externa), el 80 tampoco tiene por qué
estar libre. Un test comprueba que staging y producción son idénticos salvo por la CA, y que
ninguna plantilla tiene TLS bajo demanda.
