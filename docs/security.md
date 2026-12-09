# Seguridad

Lo básico (sesión del administrador con argon2id y cookie `__Host-` `HttpOnly; Secure; SameSite=Strict`, CSRF por
`Origin`/`Sec-Fetch-Site`, validación con Zod y CHECKs en Postgres, clonado y build sin shell y sin secretos en el
entorno) está resumido en el [README](../README.md#seguridad). Aquí está el detalle de todo lo demás.

## Modelo de amenaza

Launchpad solo despliega **repos configurados por el administrador**: no ejecuta código de
terceros. Aun así, una dependencia comprometida o un fallo en una app propia pueden convertir una app
en hostil. Las medidas buscan que una app comprometida **no pueda**:

1. Tomar el control del host o de Docker.
2. Cambiar las rutas de Caddy (secuestrar `launchpad.example.com` u otra app).
3. Llegar a los datos de Launchpad (Postgres, Redis) ni a otras apps.
4. Robar o fijar la sesión del administrador desde otro subdominio.
5. Agotar los recursos de la VM.

## Contenedores de las apps

Especificación en `apps/worker/src/container-spec.ts`. Antes de crear el contenedor,
`assertSafeSpec()` revisa la especificación final y el deploy falla si encuentra algo prohibido:

| Medida       | Valor                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Usuario      | No root. Se comprueba dos veces: (1) el `USER` de la imagen (rechaza `""`, `root`, `0`, `root:root`, `0:0`, `root:0`, `0:root`, `00`...) y (2) el uid **real** de los procesos con `docker top` tras arrancar (detecta un usuario con otro nombre y uid 0). |
| Capacidades  | `CapDrop: ALL`, sin `CapAdd`.                                                                                                                                                                                                                               |
| Escalada     | `no-new-privileges` (los binarios setuid o con capacidades de fichero no dan privilegios).                                                                                                                                                                  |
| Privilegiado | Prohibido.                                                                                                                                                                                                                                                  |
| Montajes     | Ninguno: ni bind mounts, ni `Mounts`, ni `VolumesFrom`. **El socket de Docker nunca llega a una app.**                                                                                                                                                      |
| Dispositivos | Prohibidos (`Devices`, `DeviceRequests`/GPU, reglas de cgroup).                                                                                                                                                                                             |
| Namespaces   | Prohibido compartir PID, IPC, UTS, userns o cgroupns con el host u otro contenedor. Red: solo la del proyecto (`host`, `none`, `bridge` y `container:` prohibidos).                                                                                         |
| Puertos      | Ninguno publicado. Docker se salta la cadena INPUT de iptables al publicar puertos, así que el único camino de entrada es Caddy.                                                                                                                            |
| Recursos     | `APP_CPUS` (0,5), `APP_MEMORY_MB` (512, sin swap), `APP_PIDS_LIMIT` (256). Logs con rotación (10 MB × 3). Fase 9: CPU y RAM por proyecto, nunca por encima de `APP_MAX_CPUS` (2) y `APP_MAX_MEMORY_MB` (2048), que comprueba el worker.                     |
| Init         | `Init: true` (señales y procesos zombi).                                                                                                                                                                                                                    |
| `sysctls`    | Prohibidos.                                                                                                                                                                                                                                                 |

Cada medida tiene un test unitario que la rompe y comprueba que se rechaza (`runtime-unit.test.ts`).
Además, un test de integración inspecciona el contenedor **real** y otro ejecuta comandos dentro de
él (`isolation.test.ts`: `id -u` ≠ 0, `CapEff` todo a ceros, `NoNewPrivs: 1`, sin `docker.sock`).

### Revisión de las imágenes con Dockerfile propio

- Se construyen con BuildKit sin secretos (ni build args ni variables del worker, ver la Fase 2).
- Se rechazan si corren como root, tanto por el `USER` como por el uid real.
- Su `HEALTHCHECK` se respeta, pero con nuestro ritmo de arranque; si no tienen, se usa una sonda HTTP.
- Lo que **no** se revisa: el contenido de la imagen (paquetes vulnerables, binarios setuid,
  malware). Los setuid quedan neutralizados por `no-new-privileges` y `CapDrop ALL`, pero un escáner
  (Trivy/Grype) queda como mejora posible.
- Una imagen puede declarar `VOLUME`: Docker crea un volumen anónimo, que se borra con el contenedor
  (`remove({ v: true })`). Nunca es una ruta del host.

### Límites del aislamiento de Docker (honestamente)

- Los contenedores **comparten el kernel del host**. Un fallo del kernel o de runc puede permitir
  escapar. Las medidas de arriba reducen mucho la superficie (sin root, sin capacidades, sin
  escalada, seccomp por defecto de Docker), pero no la eliminan.
- **No se usa user namespace remapping** (`userns-remap`). Si una app consiguiera uid 0 dentro, sería
  uid 0 en el host. Es una mejora posible para la Fase 8 (afecta a todo el Docker de la VM, también
  a app-externa y servicio-c, así que requiere decisión).
- No hay perfil AppArmor/SELinux propio: se usa el de Docker por defecto.
- **Docker Desktop no aplica el aislamiento entre redes bridge.** Comprobado en este equipo
  (Docker 29.8.2, WSL2): desde la red de una app se llegó a la IP de control de Caddy y a la IP del
  contenedor de Postgres de otra red, y las reglas `DROP` de Docker tenían **0 paquetes**. En un
  `dockerd` de Linux (dind, Docker 29.10.1) el mismo experimento sí quedó bloqueado. Por eso los
  tests de aislamiento entre redes se **omiten en Docker Desktop** (con el motivo explícito) y se
  ejecutan en Linux: CI y dind. El entorno de desarrollo de Windows **no** sirve como prueba de
  aislamiento.
- Las apps tienen **salida a Internet** (red no `internal`): pueden llamar a APIs externas, y también
  exfiltrar. En la VM se bloqueará el acceso a los metadatos de Oracle (`169.254.169.254`) y al host.

## Caddy y su Admin API

- La Admin API escucha **solo** en `10.201.0.2:2019`, la IP de Caddy en `lp-control`, a la que no se
  conecta ninguna app. `entrypoint.sh` rechaza arrancar si se configura en `0.0.0.0` o `:2019`.
- En las redes de las apps, Caddy tiene otra IP en la que el 2019 no escucha (test siempre activo).
  Desde las apps, la IP de control solo es inalcanzable si Docker aplica el aislamiento entre redes
  (test en Linux; ver arriba).
- El worker solo modifica rutas con `@id` `lp-project-<uuid>`: el cliente se niega a tocar
  `lp-panel` o `lp-fallback` y nunca usa `/load`.
- Hosts desconocidos → 404. **Nunca TLS bajo demanda** (con un DNS comodín, cualquiera podría hacer
  que Caddy pidiera certificados). Test sobre las tres plantillas.
- Caddy corre sin root, con `CapDrop: ALL` y `no-new-privileges`. **Hallazgo:** el binario de la
  imagen oficial lleva la capacidad de fichero `cap_net_bind_service`, y con `no-new-privileges` +
  `CapDrop ALL` el kernel se negaba a ejecutarlo ("Operation not permitted"). Se le quita con
  `setcap -r`. No hace falta: Docker permite abrir puertos bajos sin privilegios dentro del contenedor.
- **Lo mismo en las plantillas de las apps (2026-11-28, visto en la VM).** Las plantillas que sirven ficheros
  con Caddy (sitio estático y apps Node con solo `build`) usaban el binario de `caddy:2-alpine` tal cual. En
  la VM el deploy de `xavki/portfolio` fallaba con `[FATAL tini (7)] exec caddy failed: Operation not
permitted`.
  - **Mecanismo (medido en dind 29.10.1):** lo decide el bit _effective_ de la capacidad de fichero. Con
    `cap_net_bind_service=ep` y `CapDrop ALL`, el kernel rechaza el exec, con o sin `no-new-privileges`, porque
    no puede conceder una capacidad que el binario exige como efectiva. Con `=p` (sin el bit effective), el
    exec funciona. `no-new-privileges` solo, sin `CapDrop ALL`, tampoco lo provoca.
  - **Por qué no lo vieron los tests:** la `caddy:2-alpine` actual (2.11.9) trae `=p`, tanto en Docker
    Desktop como en dind y en los runners del CI, y `runtime.test.ts` (sitio estático con la especificación
    real) pasaba en x64 y arm64. La VM tenía una base con `=ep`. Lo más probable es una `caddy:2-alpine`
    más antigua ya descargada: `docker buildx build` usa la imagen local si existe y no vuelve a descargarla.
    No está comprobado.
  - **Corrección:** las plantillas quitan las capacidades de fichero del binario
    (`RUN if [ -n "$(getcap /usr/bin/caddy)" ]; then setcap -r /usr/bin/caddy; fi`). Es condicional porque
    `setcap -r` falla si el binario ya no tiene ninguna. El contenedor no recibe ningún permiso nuevo.
  - **Test (`template-caps.test.ts`, Docker real, CI x64 y arm64):** construye las dos plantillas sobre una
    base forzada al peor caso (`setcap cap_net_bind_service=+ep`). Las arranca con `buildAppContainerSpec`
    (la especificación real), más raíz de solo lectura, y exige un 200, ningún reinicio y `getcap` vacío.
    También comprueba que, con la base oficial actual, la imagen generada no conserva capacidades.
    Mutación (sin la línea `setcap`): los tres tests fallan, los dos de arranque con el mismo
    `exec caddy failed: Operation not permitted` de la VM.
- `X-Forwarded-For` se fija a la IP de quien conecta con Caddy y se eliminan `X-Real-IP`,
  `Forwarded`, `True-Client-IP` y `CF-Connecting-IP`. Test con una app que devuelve sus cabeceras:
  se envió `6.6.6.6` y la app recibió `10.209.0.1`.

## Token de Cloudflare

- Permiso **solo `Zone → DNS → Edit`**, limitado a la zona **`example.com`** (Zone Resources →
  Include → Specific zone). Recomendado: fecha de caducidad y, si se puede, filtro de IP (la de la VM).
- **Solo por variable de entorno** (`CLOUDFLARE_API_TOKEN`) y **solo para el contenedor de Caddy**.
  La API y el worker no lo ven. La plantilla contiene el _placeholder_
  `{env.CLOUDFLARE_API_TOKEN}`, que Caddy resuelve en memoria: el token no se escribe en ningún
  fichero ni en la imagen. `.env` está en `.gitignore`.
- **Hallazgo:** si el formato del token no le gusta, el módulo `caddy-dns/cloudflare` **incluye el
  token en su mensaje de error** (comprobado con un valor ficticio:
  `API token '<valor>' appears invalid`). Por eso `entrypoint.sh` valida el formato
  (`[A-Za-z0-9_-]{35,80}`) antes de arrancar Caddy y falla sin mostrar el valor.
- Si se filtra, permite modificar el DNS de `example.com`: hay que revocarlo en Cloudflare y crear otro.
- No aparece en el repositorio, ni en los logs, ni en este informe.

## Sesión del administrador frente a las apps

Las apps viven en subdominios **hermanos** del panel (`app.example.com` frente a `launchpad.example.com`).
Para el navegador son el **mismo sitio**.

- **CSRF:** `SameSite=Strict` **no** frena una petición desde `evil.example.com`, porque es del mismo
  sitio. La frena la comprobación de `Origin` (debe ser exactamente `WEB_ORIGIN`) o de
  `Sec-Fetch-Site: same-origin` (sería `same-site`). Hay un test con ambos casos.
- **Cookie tossing:** una app podría plantar una cookie con `Domain=example.com` y el mismo nombre. La
  cookie se llama **`__Host-lp_session`**: el navegador solo la acepta con `Secure`, `Path=/` y sin
  `Domain`, así que ningún subdominio puede crearla ni pisarla. Hay un test sobre la cabecera
  `Set-Cookie`.
- El panel nunca comparte host con una app: `launchpad` está reservado (Zod + CHECK en la BD), y se
  pueden reservar más con `RESERVED_SUBDOMAINS`. El worker lo comprueba de nuevo antes de publicar.

## `trustProxy`

- `TRUST_PROXY` es una lista de IPs o redes **concretas**. Se rechazan `true`, `*`, cualquier `/0` y
  los valores mal formados. Es obligatorio en producción.
- Solo si la conexión viene de esa IP se usa `X-Forwarded-For` para `request.ip` (rate limit, logs).
- Tests: desde la IP de Caddy, dos clientes distintos tienen límites separados. Desde otra IP,
  cambiar `X-Forwarded-For` no permite saltarse el límite. Sin `TRUST_PROXY` no se confía en nadie.

## Propiedad de los recursos

El Docker de la VM es compartido (app-externa, servicio-c...). Antes de parar, borrar o desconectar algo, el
worker comprueba con los datos que devuelve Docker:

- el **nombre exacto** (no un prefijo),
- `launchpad.managed=true` y el **rol**,
- que `launchpad.project` (y `launchpad.deployment`) **coinciden** con los ids esperados.

Si algo no cuadra, lanza `OwnershipError` y no lo toca. Tests: un contenedor ajeno con el nombre
exacto esperado, una red ajena con el nombre de la red del proyecto y un contenedor etiquetado para
un proyecto inexistente no se tocan; los contenedores sin etiquetas de Launchpad siguen idénticos
tras limpiar y reconciliar.

## Secretos en los logs

- El log del deploy contiene la salida de git, BuildKit y Launchpad, y, si la versión no arranca,
  las últimas 30 líneas del log de la app, saneadas de ANSI y caracteres de control. Desde la Fase 5
  los valores de las variables del proyecto se ocultan en todo ello (ver «Variables de entorno»).
- Ningún mensaje de Launchpad imprime variables de entorno. La validación del entorno solo muestra
  _qué_ variable falla, nunca su valor.

## Webhooks y rollback (Fase 4)

| Riesgo                                | Medida                                                                                                                                                                                                                           | Test                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Webhook falsificado                   | HMAC-SHA256 por proyecto sobre los bytes exactos, `timingSafeEqual` con comprobación previa de longitud (sin 500)                                                                                                                | firma: otro secreto, un byte cambiado, mismo JSON con otros espacios, cabecera ausente o mal formada |
| Averiguar qué proyectos existen       | Mismo 401 (cuerpo idéntico) para firma inválida, proyecto inexistente, id mal formado y proyecto sin webhook. Con proyecto inexistente se calcula **igualmente** el HMAC con un secreto ficticio y se descifra un valor ficticio | espía de la verificación + medianas de tiempo                                                        |
| Repetición                            | GUID único (cubre los reenvíos de GitHub). Como el GUID no va firmado, además se construye siempre el HEAD de la rama: una repetición con GUID nuevo solo provoca un redeploy de lo actual                                       | GUID repetido; GUID nuevo durante un deploy → se agrupa                                              |
| Agotar el límite de un proyecto       | Límite por proyecto solo para firmas válidas; las inválidas cuentan por IP y nunca bloquean una entrega válida                                                                                                                   | 20 mal firmadas → 3×401 + 17×429, y después una bien firmada → 200                                   |
| DoS por tamaño                        | Límite de 5 MB en la ruta (413)                                                                                                                                                                                                  | cuerpo de más de 5 MB                                                                                |
| Secreto filtrado                      | Cifrado con AES-256-GCM y AAD = id del proyecto (no se puede copiar entre proyectos). Mostrado una sola vez. Nunca en respuestas, logs ni en la tabla de entregas (solo metadatos). Rotación inmediata                           | AAD, manipulación, el secreto no está en los logs ni en `GET`                                        |
| Inyección vía `ref`                   | El `ref` solo se compara; git usa `project.branch`                                                                                                                                                                               | —                                                                                                    |
| Payload de otro repositorio           | `repository.full_name` debe coincidir con `repoUrl`                                                                                                                                                                              | `repo_mismatch`                                                                                      |
| Rollback a la imagen de otro proyecto | El worker comprueba la etiqueta `launchpad.project` de la imagen                                                                                                                                                                 | BD manipulada → rechazado                                                                            |
| Que un push deshaga un rollback       | El rollback pausa el deploy automático y descarta el push pendiente (transacción)                                                                                                                                                | flag y `auto_deploy` tras el rollback; 409 sin cambios                                               |

**Qué protege (y qué no) el límite por IP:** se aplica **después** de buscar el proyecto, descifrar el secreto
y calcular el HMAC (hasta 5 MB). Ese orden es necesario para que una entrega válida desde una IP saturada
(GitHub comparte IPs) siga pasando. Por tanto, el límite por IP responde 429 y reduce el ruido en la BD y
en los logs, pero **no ahorra CPU ni ancho de banda** frente a una avalancha. El freno de volumen real
(peticiones y bytes por IP antes de llegar a la API) corresponde a Caddy y se configurará en la Fase 8.

**`MASTER_KEY`:** 32 bytes aleatorios en base64 (`openssl rand -base64 32`).

- **En la API y en el worker** (cambio de la Fase 5; Caddy no la recibe). El worker la necesita porque es
  quien crea los contenedores y lanza `buildx`: tiene que tener las variables en claro en ese momento.
  Las alternativas eran peores: que la API las metiera descifradas en el job de BullMQ (quedarían en
  claro en Redis) o un endpoint interno que el worker llamara al arrancar (más piezas y un token
  interno). Mantener la clave fuera del worker protegía muy poco: el worker tiene el socket de Docker,
  que equivale a root en el host, y puede leer el `Env` de cualquier contenedor con `docker inspect`.
- **Nunca llega a los procesos hijos** (git, `docker buildx`): el worker les pasa un entorno de lista
  blanca (`safeEnv` en `apps/worker/src/run-command.ts`). Lo comprueba un test que lanza un proceso
  real con `MASTER_KEY` y `MASTER_KEY_PREVIOUS` definidas (mutación E12).
- Hay que hacer **copia de seguridad fuera del servidor** (gestor de contraseñas). Si se pierde, los
  secretos cifrados no se pueden recuperar: hay que regenerar los webhooks y volver a introducir las
  variables.
- Nunca va en el repo, la imagen ni los logs. Si su formato es inválido, ni la API ni el worker
  arrancan, y el error dice qué variable falla, no su valor.

### Rotación de la `MASTER_KEY`

Durante la rotación conviven dos claves: `MASTER_KEY` (la nueva, con la que se cifra) y
`MASTER_KEY_PREVIOUS` (la anterior, solo para descifrar). Al descifrar se prueba la nueva y, si falla,
la anterior. Es seguro porque GCM autentica: con la clave equivocada falla la etiqueta, nunca devuelve
basura. El formato guardado (`v1:`) no cambia.

1. `openssl rand -base64 32` → clave nueva. Guárdala en el gestor de contraseñas **antes** de seguir.
2. En la API y en el worker: `MASTER_KEY=<nueva>` y `MASTER_KEY_PREVIOUS=<anterior>`. Reinicia ambos.
   Todo sigue funcionando: lo antiguo se descifra con la anterior y lo nuevo se cifra con la nueva.
3. `pnpm --filter @launchpad/api keys:rotate`. Vuelve a cifrar con la clave nueva **todas** las columnas
   cifradas (`project.webhook_secret_enc`, `project.repo_token_enc` y `project_env_var.value_enc`) en una
   sola transacción. Es
   idempotente y solo imprime cuántos secretos ha tocado. Si una fila no se puede descifrar con ninguna
   de las dos claves, aborta sin cambiar nada y dice qué fila es (nunca su valor).
4. Quita `MASTER_KEY_PREVIOUS` de la API y del worker y reinicia. Si en el paso 3 todo estaba con la
   clave nueva, el script sin `MASTER_KEY_PREVIOUS` lo confirma («ya estaban con la clave nueva»).

Un test recorre el esquema y falla si aparece una columna `*_enc` que el script no rota.

**Si la clave se ha filtrado junto con la BD, rotarla no basta:** quien tenga la copia puede descifrar
los valores de esa copia. Hay que cambiar los propios secretos: regenerar el secreto del webhook y
cambiar las credenciales en su origen (contraseñas de BD, claves de API...).

## Variables de entorno (Fase 5)

Dos ámbitos, con reglas distintas:

- **`runtime` (secretos):** se descifran en el worker justo antes de crear el contenedor y van solo a su
  `Env`. Nunca pasan por el build ni quedan en la imagen. El panel no vuelve a mostrar el valor una vez
  guardado y la API no lo devuelve nunca: editar es reemplazar.
- **`build` (públicas, como `VITE_*`):** llegan a `docker buildx` como `--build-arg NOMBRE` **sin valor**:
  docker lo lee de su propio entorno, así que no aparece en los argumentos del proceso (visibles con
  `ps`). En las imágenes generadas se declaran con `ARG` justo antes de `run build`. Quedan visibles
  en `docker history` si un paso de la imagen final las usa y, si el código las usa, dentro del bundle.
  El panel lo avisa y pide confirmación si una variable de build parece un secreto (`SECRET`, `TOKEN`,
  `PASSWORD`, `DATABASE_URL`...) o no lleva un prefijo público.

Protecciones:

| Riesgo                                                                            | Mitigación                                                                                                                                                            | Comprobado con                                   |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Alguien cambia en la BD el ámbito de un secreto a `build` (acabaría en la imagen) | El ámbito va en la AAD (`env-var:<proyecto>:<ámbito>:<nombre>`): el descifrado falla y el deploy no se hace                                                           | Test con Docker real; mutación E1                |
| Un valor se copia de una variable o un proyecto a otro en la BD                   | Proyecto y nombre también van en la AAD                                                                                                                               | Tests de cifrado                                 |
| Arrancar con un entorno incompleto                                                | Si una variable no se descifra, el deploy falla antes de clonar y la versión en marcha sigue                                                                          | Test con Docker real; mutación E11               |
| Un valor aparece en el log del deploy                                             | El `LogSink` oculta cada valor (`[oculto:NOMBRE]`) antes de escribir en Redis y en Postgres: primero quita los códigos de control, luego oculta y solo después trunca | Tests; mutaciones E4 y E14                       |
| La app imprime su secreto y no arranca                                            | Las líneas de su log que se copian al deploy se ocultan también en `startRelease` (vale también para «Arrancar», que no pasa por el `LogSink`)                        | Test; mutación E5                                |
| La API devuelve o registra un valor                                               | Las respuestas nunca llevan valores runtime; Fastify no registra cuerpos; los errores de Zod no repiten el valor                                                      | Tests con captura del log de la API; mutación E2 |
| Una variable de build pisa `DOCKER_HOST`, `PATH`... en el entorno de docker       | Nombres reservados en Zod, CHECK de la BD, revalidación en el worker y comprobación final en `buildEnv`                                                               | Tests; mutación E6                               |
| Rollback o «Arrancar» con un secreto ya rotado                                    | Siempre se usan las variables runtime **actuales** del proyecto                                                                                                       | Tests con Docker real                            |

Límites conocidos:

- Ocultar es **de buen esfuerzo**: los valores de menos de 6 caracteres no se ocultan (el panel lo avisa),
  y si la app imprime el valor transformado (base64, partido en trozos) no se detecta.
- El `Env` del contenedor es legible con `docker inspect` por quien tenga el socket de Docker (solo la
  API y el worker). Docker no ofrece secretos en ficheros fuera de Swarm.
- Los logs de la app en vivo (Fase 6) tendrán que usar el mismo ocultador (`createMasker` en
  `packages/shared`).

## Repos privados de GitHub (Fase 5b)

Cada proyecto puede guardar un **token de GitHub** con el que el worker clona su repo. Recomendado: un
token _fine-grained_ limitado a ese repositorio, con solo `Contents: Read-only` y con caducidad. Se admite
uno clásico (`ghp_`), pero el panel lo desaconseja porque da acceso a todos los repos de la cuenta.

- **Cifrado** igual que el resto de secretos, con AAD `repo-token:<projectId>`: copiar el token cifrado a
  otro proyecto en la BD hace fallar el descifrado (test con Docker real; mutación P5). Lo rota
  `keys:rotate` (mutación P8).
- **Solo se escribe.** `PUT /api/projects/:id/repo-token` responde con el proyecto (`repoTokenConfigured`),
  nunca con el token ni su versión cifrada (mutación P4). Tampoco aparece en los logs de la API.
- **Formato estricto** (`github_pat_` o `ghp_` y solo letras, números y `_`), en la API (mutación P9) y otra
  vez en el worker antes de usarlo (mutación P6). Así un salto de línea no puede inyectar otras cabeceras
  HTTP.
- **Cómo llega a git:** como cabecera `Authorization: Basic base64(x-access-token:<token>)` configurada por
  **entorno** (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraHeader`,
  `GIT_CONFIG_VALUE_0`).
  - Nunca en la URL (mutación P1): una URL con credenciales queda escrita en el `.git/config` del clon, que
    forma parte del contexto del build. Si el `.dockerignore` del repo no excluye `.git`, acabaría dentro de
    la imagen. Además, git repite la URL en sus mensajes de error.
  - Nunca en los argumentos (`-c` se ve con `ps`).
  - Lo configurado por entorno no se escribe en ningún fichero.
- **Solo para `https://github.com/`** (mutación P3). Comprobado con git real y dos servidores locales
  (`test/git-auth.test.ts`): la cabecera llega al prefijo configurado, no se manda a una URL fuera de él y
  **no se reenvía tras una redirección a otro host** (git 2.45 con curl). En producción, además, el clonado
  solo admite la primera redirección (`http.followRedirects=initial`) y solo por HTTPS.
- **En el log del deploy** el token y su forma en base64 se ocultan como `[oculto:REPO_TOKEN]` (mutación P7).

Pendiente: la prueba con un repo privado real de GitHub (`LP_TEST_GITHUB_TOKEN`) no se ha ejecutado
porque ese token no existe todavía (ver `docs/deploy.md`).

## Servicios del servidor (Fase 6b, solo lectura)

La página «Servidor» muestra **todos** los contenedores de la máquina, también los ajenos a Launchpad
(app-externa, servicio-c, sus bases de datos...). No hay ningún endpoint para arrancarlos, pararlos ni borrarlos (un test lo
comprueba). Eso irá en la Fase 6c, con confirmación.

**Lista blanca.** De `docker inspect` solo pasa lo que construye `toServiceInfo` (`apps/worker/src/services.ts`),
un objeto nuevo, antes de Redis:

| Se lee                                                                             | Se descarta siempre                                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Nombre, id corto, imagen (`repo:tag` o id corto)                                   | **`Config.Env`** (las contraseñas de otros servicios)                                 |
| Estado, inicio, código de salida, OOM, salud, reinicios                            | **`Config.Cmd`, `Entrypoint`, `Path`, `Args`** (comandos con secretos)                |
| Puertos publicados (IP, puerto del host, puerto interno, protocolo)                | **Rutas del host de los montajes** (`Source`) y `HostConfig.Binds`                    |
| Nombres de las redes                                                               | IPs, MAC y gateways de las redes                                                      |
| Tipo y destino de cada montaje                                                     | Todas las etiquetas salvo `launchpad.*` y el proyecto/servicio de Compose             |
| Límite de memoria; privilegiado, red del host y socket de Docker, solo como avisos | `LogConfig`, `SecurityOpt`, `Devices`, `ExtraHosts`, `Dns` y el resto de `HostConfig` |

Tests con un `inspect` de ejemplo y con un contenedor real con secretos en las variables, el comando, una
etiqueta y la ruta de un montaje. Mutaciones S1–S5: copiar `Env`, el comando, las etiquetas, la ruta del host o
las IPs.

**Avisos de seguridad:**

- Puertos publicados en todas las interfaces (`0.0.0.0`, `::`), el caso de la BD de la VM de la Fase 5. `127.0.0.1`
  no se marca.
- Socket de Docker montado, contenedor privilegiado y red del host.
- Mutaciones S12 y S13: no marcar `0.0.0.0` y marcar `127.0.0.1`.

**Grupos y privilegios:**

- «Launchpad · apps»: etiquetas de Launchpad **y** el nombre exacto que Launchpad da a ese deploy (la misma regla
  que la comprobación de propiedad).
- «Launchpad · plataforma»: se reconoce por **nombre** (`PLATFORM_CONTAINERS`, por defecto `launchpad-*`) y es
  **solo visual**. Un contenedor ajeno llamado `launchpad-x` se ve como plataforma pero no gana nada: sus logs siguen
  exigiendo activación (test con un contenedor real; mutaciones S7 y S8).

**Logs de contenedores ajenos y de la plataforma:**

- **Desactivados por defecto.** Se activan uno a uno aceptando el aviso «Launchpad no puede ocultar sus secretos»
  (`acknowledge: true`, mutación S9).
- La activación se comprueba en la API (403, mutación S11) **y en el worker**, que no sigue un contenedor sin
  activación aunque haya interés en Redis (mutación S6).
- Cada activación y desactivación se registra (contenedor y cuándo) y se ve en el panel (mutación S10).
- Sin ocultación, porque no es posible, pero con los frenos de la Fase 6: sin códigos de control, líneas truncadas y
  como mucho 100 líneas por segundo.
- Stream de 10 minutos, últimas 100 líneas, nunca en Postgres.
- Las apps de Launchpad no se siguen por aquí: sus logs, ocultados, están en la página del proyecto.

**Métricas de la máquina:** `docker info` (CPU y RAM totales: siempre del host real, los da el propio
demonio) y `docker system df` (cada 10 min). Carga, memoria libre y disco:

- **En desarrollo**, lo que ve el propio contenedor del worker (aproximado): `os.loadavg`,
  `os.totalmem`/`freemem` y `statfs` de su raíz.
- **En producción (Fase 8a)**, lo REAL de la VM, con el montaje más estrecho que lo permite — nunca
  `/proc` entero ni la raíz del host completa (`docker-compose.prod.yml`), con
  `HOST_PROC_PATH`/`HOST_DISK_PATH`:
  - Solo 4 ficheros de `/proc` (`meminfo`, `loadavg`, `stat`, `uptime`), montados uno a uno. `/proc`
    entero expondría los metadatos de TODOS los procesos del host (`/proc/<pid>/...`), no solo los
    del worker.
  - Para el disco, nunca la raíz del host (se podría leer cualquier fichero, incluidos los `.env` de
    otros servicios de la misma VM): una carpeta propia y vacía (`/var/lib/launchpad/diskprobe`), en
    el MISMO sistema de ficheros que `/` — `statfs` da el total/libre del sistema de ficheros que
    contiene la ruta, no de la carpeta en sí, así que una carpeta vacía ya basta para medir el disco
    real. Comprobado: si esa carpeta estuviera en un punto de montaje distinto (por ejemplo, si
    `/var/lib` tuviera su propio volumen), daría las cifras de ESE volumen, no las de `/` — por eso
    `docs/deploy.md` pide comprobar con `df -h` que están en el mismo dispositivo antes de fiarse.
  - Se lee `/proc/meminfo` y `/proc/loadavg` del host a mano (Node no permite indicarle a
    `os.loadavg()` una ruta distinta de la suya) — `MemAvailable`, no el `MemFree` crudo, es la
    misma cifra que `free` muestra en «disponible». Comprobado contra el `MemTotal` real que ya daba
    `docker info` (coincide).
  - Todos los montajes son de solo lectura. El riesgo que queda, con esto, es mínimo: el worker ve 4
    valores concretos del host y el tamaño de un sistema de ficheros, nada más — no los metadatos de
    otros procesos ni el contenido de otros ficheros del disco.

## Monitorización y alertas (Fase 6)

| Riesgo                                                         | Mitigación                                                                                                                                                                                       | Comprobado con                                    |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| Más procesos tocando Docker                                    | Solo el worker. La API lee Redis y no tiene el socket. Solo se leen contenedores con etiquetas de Launchpad y el nombre esperado para ese deploy                                                 | Tests; mutación M4                                |
| Secretos en los logs de la app                                 | El worker oculta los valores de las variables del proyecto antes de escribir en Redis. Si no puede descifrarlas, no muestra los logs (no los muestra sin ocultar)                                | Test con Docker real; mutación M1                 |
| Una app muy habladora llena Redis                              | 100 líneas/s por contenedor (con aviso de las omitidas), stream con tope y caducidad, tope de visores SSE                                                                                        | Tests; mutación M7                                |
| El webhook de Discord es un secreto                            | Solo en el entorno del worker (`DISCORD_WEBHOOK_URL`). Nunca en la BD, el panel ni los logs; los errores de envío no incluyen la URL                                                             | Tests                                             |
| SSRF con la URL del webhook                                    | Solo `https` y `discord.com`, `ptb.discord.com`, `canary.discord.com` o `discordapp.com`, sin puerto ni credenciales y con la ruta `/api/webhooks/<id>/<token>`. Se valida al arrancar el worker | Tests (incluidos dominios parecidos); mutación M5 |
| La alerta filtra datos                                         | Mensaje corto, ocultado otra vez con todas las variables del proyecto y sin logs                                                                                                                 | Tests; mutación M6                                |
| Menciones masivas (`@everyone`) desde un mensaje               | `allowed_mentions: { parse: [] }` en cada envío                                                                                                                                                  | Test                                              |
| Avalancha de alertas                                           | Espera mínima de 15 min por proyecto y tipo, en serie                                                                                                                                            | Tests; mutaciones M2 y M9                         |
| Falsas alarmas al desplegar, hacer rollback, «Aplicar» o parar | Solo se avisa de deploys que siguen `running` en la BD                                                                                                                                           | Test con los cuatro casos; mutación M3            |

Límites conocidos:

- Ocultar los logs es de buen esfuerzo, como en la Fase 5.
- Si Discord no responde, la alerta queda en el historial como «no enviada»; no se reintenta más tarde.

## Bases de datos de las apps (Fase 5)

La red de cada app tiene salida a Internet y está aislada del resto. Por tanto:

- **Base de datos externa (Neon, Supabase, RDS...):** funciona poniendo `DATABASE_URL` como variable
  runtime. Comprobado con Docker real (test opcional `apps/worker/test/external-db.test.ts`): una app
  Node desplegada con el pipeline real consultó una Postgres pública por Internet.
- **Base de datos de la misma VM (fuera de Launchpad), por ejemplo la de app-externa:** no debe ser accesible.
  Experimento en un dockerd de Linux (dind 29.10.1) con `infra/dev/same-vm-db-check.sh`:

  | Desde la red de una app hacia...                                  | Sin reglas    | Con `INPUT -i lp-+ DROP` (Fase 8) | Además con la regla DNAT |
  | ----------------------------------------------------------------- | ------------- | --------------------------------- | ------------------------ |
  | Contenedor de otra red Docker, por su IP                          | Bloqueado     | Bloqueado                         | Bloqueado                |
  | Puerto **publicado** de ese contenedor (`-p 15432:5432`)          | **Accesible** | **Accesible**                     | Bloqueado                |
  | Servicio en la red del host (como un Postgres instalado en la VM) | **Accesible** | Bloqueado                         | Bloqueado                |
  | Puerto publicado solo en `127.0.0.1`                              | Bloqueado     | Bloqueado                         | Bloqueado                |
  | Control: la propia red de la app (camino de Caddy)                | Accesible     | Accesible                         | Accesible                |
  | Control: salida a Internet                                        | Sí            | Sí                                | Sí                       |

  **Hallazgo:** la regla de la Fase 8 (`INPUT`) no cubre los puertos publicados de otros contenedores,
  porque ese tráfico va por DNAT y `FORWARD`, no por `INPUT`. La regla
  `iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP` lo bloquea sin romper la salida
  a Internet (por IP) ni el camino de Caddy. Se ha añadido a las comprobaciones de
  `infra/vm/phase8-isolation-check.sh` (no se ha ejecutado nada en la VM).

  **Decisión (2026-11-26): no se aplica ahora; se probará en la VM en la Fase 8**, junto con app-externa y servicio-c.
  Efecto secundario a vigilar: descarta TODO el
  tráfico con DNAT que salga de una red de app. Eso incluye una app que llame a otra (o al panel) por su
  dominio público si la VM resuelve ese dominio a su propia IP y el tráfico vuelve por el host (hairpin
  hacia los puertos 80/443 publicados de Caddy). En dind no se probó ese caso ni la resolución DNS. Hay
  que comprobarlo en la VM, junto con app-externa y servicio-c, antes de aplicarla.

- **Opciones sin romper el aislamiento** (no implementadas, se decidirán más adelante):
  1. Bases de datos gestionadas por proyecto (Fase 7): un Postgres por proyecto **dentro de la red del
     propio proyecto**, sin puertos publicados. Es la opción recomendada.
  2. Conectar a mano el contenedor de esa base de datos a la red del proyecto (`docker network connect`).
     Solo esa app lo vería, pero mezcla un servicio ajeno con Launchpad y la reconciliación no lo conoce.
  3. Exponer la base de datos por Internet con TLS y credenciales propias y tratarla como externa.
  4. Una excepción en iptables hacia el host. **Debilita el aislamiento** y no se hará sin consultarlo.

## PostgreSQL gestionado por proyecto (Fase 7)

Cada proyecto puede tener su propio PostgreSQL. El caso guía es app-externa: dejar su BD propia de la VM y pasar
a una gestionada sin perder datos.

**Contenedor de la BD.** Lo define `buildDbContainerSpec` y lo revisa `assertSafeDbSpec` antes de crearlo,
igual que las apps:

- Imagen fijada por tag y digest: `postgres:17.12-alpine@sha256:f9cf…`, el índice multi-arch, con variante arm64.
- **Sin root:** arranca con el usuario postgres de la imagen (`70:70`). Lo comprobé en un spike con un volumen
  nuevo: Docker copia los permisos del directorio de datos de la imagen y Postgres se inicia sin pasar por root.
- `CapDrop: ALL`, `no-new-privileges` y **raíz de solo lectura**. Solo hay dos tmpfs (el socket local y `/tmp`).
- El volumen con nombre es el **único montaje**. Nunca hay una ruta del host.
- **Sin puertos publicados ni expuestos.** Tiene límites de CPU, RAM y procesos, healthcheck con `pg_isready` y
  reinicio automático.
- Etiquetas `launchpad.role=db`, `db-network` y `db-volume`, con comprobación de propiedad (nombre exacto y
  etiquetas) antes de tocar el contenedor, la red o el volumen.

**Aislamiento:**

- La BD vive en una red **solo suya** (`ld-<12hex>`, `Internal: true`), sin salida a Internet. En esa red
  solo están la BD y las apps de su proyecto.
- **Caddy no está en ella.** Es una diferencia con la red de la app, a la que Caddy sí se conecta.
- **Hueco corregido (2026-11-28): la pasarela de la red `ld-` hacia el host.**
  - `Internal: true` **no** quita la IP de pasarela del bridge del host. Comprobado en dind 29.10.1: con una
    red interna normal, el bridge tiene `x.x.0.1` y un contenedor de esa red llega por ella a un servicio del
    host. Una app con BD gestionada está en su `lp-…` y en su `ld-…`, y la regla `INPUT -i lp-+ -j DROP`
    no cubre la interfaz `ld-…`.
  - **Primera capa (worker):** las redes `ld-` se crean con
    `com.docker.network.bridge.gateway_mode_ipv4=isolated` (Docker 28.0 o posterior, solo con `Internal`):
    Docker no asigna ninguna IP al bridge. Comprobado en dind: el bridge queda sin IPv4, y la app sigue
    llegando a su BD por nombre (DNS embebido). `isolation.test.ts`: 14/14 en dind 29.10.1 con el cambio.
  - **Segunda capa (VM):** `iptables -I INPUT -i ld-+ -j DROP` en `launchpad-iptables.sh`
    (`infra/host/launchpad-iptables.sh`, ver `docs/install.md` §6). Cubre también las redes `ld-` creadas antes del cambio: el worker reutiliza una
    red existente, no la recrea.
  - `phase8-isolation-check.sh` lo comprueba con una red `ld-` de prueba **con** IP de pasarela (el peor
    caso) y con un control positivo (la app llega a su BD). En dind, con una cadena INPUT como la de Oracle:
    sin la regla, 2 fallos (falta la regla y la app llega al host por `10.203.250.1`); con ella, 21 OK.
  - Tests unitarios (`runtime-unit.test.ts`): las redes del worker llevan `bridge.name` `lp-<12hex>` y
    `ld-<12hex>` (sin él, la interfaz sería `br-<id>` y ninguna regla la cubriría), la `ld-` con
    `isolated`. Las redes del compose (`lp-control`, `lp-data`) **no** tienen una interfaz que encaje con
    `lp-+` o `ld-+`: son `br-<id>`. Si encajaran, las reglas de la VM cortarían el tráfico del worker hacia
    la Admin API de Caddy y hacia Postgres/Redis. Mutaciones: sin `isolated`, sin `bridge.name` en
    `lp-`/`ld-` y con `bridge.name: lp-control` en el compose → los cuatro casos fallan.
- Tests en `isolation.test.ts`. Se ejecutan en el Linux del CI y en dind (14/14 en dind 29.10.1):
  - la app llega a su BD;
  - el nombre de la BD de otro proyecto no resuelve;
  - **la otra app no llega por IP**;
  - **un contenedor ajeno en otra red no llega por IP**;
  - **la BD no sale a Internet ni a la pasarela ni a Caddy**.
- Mutaciones F1 a F4 y F25.

**Credenciales:**

- La contraseña del rol `app` la genera la API (32 bytes aleatorios). Se guarda cifrada con la MASTER_KEY y la
  AAD `managed-db:<projectId>:app-password`, y la rotación de claves la cubre.
- **Nunca sale de la API:** el panel ve `postgres://app:••••••@lp-db-<id>:5432/app` (decisión D5).
- **El rol `app` no es superusuario** (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`): no
  puede ejecutar programas del servidor (`COPY … PROGRAM`, comprobado).
- El superusuario tiene una contraseña aleatoria **que no se guarda**. El worker administra por el socket local
  del contenedor con `docker exec` y no tiene ningún camino de red hasta la BD.
- Por la red, Postgres exige `scram-sha-256`. Comprobado: con otra contraseña, `password authentication
failed`.
- La URL se inyecta solo al crear el contenedor de la app y se oculta en los logs, junto con la contraseña sola.
  Mutación F17.
- Si existe una variable del proyecto con el mismo nombre, la API responde **409** en los dos sentidos y el worker
  tampoco arranca: nunca hay una prioridad silenciosa (D2). Mutaciones F15 y F16.

**Datos, borrado y rollback:**

- Borrar la BD, o un proyecto que la tiene, exige **escribir el nombre del proyecto**. Mutaciones F19 y F26.
- La opción de **copia final** viene marcada por defecto. El worker la hace antes de borrar el volumen y **si
  falla, no borra nada**. Mutaciones F9 y F10.
- La reconciliación recrea un contenedor de BD que falte sobre el mismo volumen, **sin perder datos**, y avisa.
  **Nunca borra volúmenes.** Mutación F8.
- Un **rollback no devuelve la BD atrás**: el diálogo lo avisa. Restaurar una copia es una acción aparte.

**Copias, restauración e importación:**

- **Copia:** `pg_dump -Fc --no-owner --no-acl` como `app`, a `BACKUPS_DIR/<uuid>.dump` (0600).
  - Siempre se verifica con `pg_restore --list`. Una copia que no se puede leer queda `failed`, nunca `ok`.
    Mutaciones F12 y F13.
  - Se guardan su tamaño y su sha256.
  - Programación: diaria a las 03:00, hora de Madrid.
  - Retención: 7 programadas; manuales sin caducidad; previas, 7 días; finales, 30 días. Mutación F14.
- **Restaurar e importar reemplazan el contenido:**
  - antes, una copia automática (mutación F11);
  - luego `DROP OWNED BY app` como superusuario;
  - después se carga **como `app`, en una sola transacción** (mutación F6);
  - si falla, se vuelve a cargar la copia previa;
  - al restaurar se comprueba el sha256: un fichero que ha cambiado no se restaura;
  - solo se restauran copias del propio proyecto (mutaciones F21 y F22).
- **Un dump malicioso** se importa como `app`: no puede usar `COPY … PROGRAM`, cambiar de dueño ni crear
  extensiones que no son de confianza.
  - Un SQL plano con `ALTER … OWNER TO` falla con un mensaje que explica cómo generar el dump
    (`pg_dump -Fc --no-owner --no-acl`).
- **Un dump de una versión mayor más nueva** que la BD (por ejemplo, de PostgreSQL 18) se rechaza dos veces:
  - en la API, al momento, leyendo la cabecera sin Postgres;
  - en el worker, con `pg_restore --list`.
  - Mutaciones F23 y F24.
- **Descargas:** el fichero sale del id (un uuid) y la ruta se comprueba dentro del directorio. Cada descarga
  queda registrada.
  - La API solo **lee** las copias. Borrar una desde el panel = marcarla como caducada; el worker borra el fichero.

**Lo que NO cubre:**

- Las copias están **en el mismo disco** que la BD y sin cifrar, con el mismo nivel de confianza que el volumen.
  Protegen de errores y borrados, no de perder la VM. Copias fuera de la máquina y cifradas: Fase 8 o después.
- Sin cuota por volumen (el driver local no la tiene): una BD puede llenar el disco. Se ve el tamaño en el panel
  y cada copia comprueba el espacio libre antes de empezar.
- La contraseña está en el `Env` del contenedor de la app, visible con `docker inspect` solo para quien tiene el
  socket (que ya equivale a root). La lista blanca de «Servidor» no la deja salir.
- **Rotar la contraseña:** entre el `ALTER ROLE` y la app recreada, las conexiones nuevas fallan unos segundos.

**Hallazgo técnico: `docker exec` con stdin.** Al cerrar stdin, Docker corta también la salida del exec: lo que
el proceso escribe después se pierde. Comprobado con Docker Desktop: `cat; echo fin` nunca devolvía «fin» y
`psql` devolvía la salida vacía con código 0. Con stdin, la orden escribe su salida en `/tmp` (tmpfs) y el
worker la lee al terminar con un segundo exec. Comprobado con 20 MB de entrada.

## Rutas externas (proxy de app-externa detrás de Caddy)

Ver también `docs/architecture.md` → «Rutas externas».

- **Red dedicada, la mínima:** `launchpad-ext-<nombre>` es `Internal` (sin salida) y `isolated` (sin IP en el
  bridge del host, como las redes `ld-`). Por parte de Launchpad solo se conecta **Caddy**, nunca una app.
  Su interfaz en el host es `br-<id>`: no le afectan las reglas `-i lp-+` ni `-i ld-+`.
- **IP fija de Caddy (`.2`) para `trusted_proxies`:** la subred se guarda en la BD y las IPs dinámicas
  salen de `.128/25`. Así ningún otro contenedor puede quedarse la `.2`, que es el problema que tuvo
  `lp-control` en la VM. El destino solo debe aceptar `X-Forwarded-For` de esa IP.
- **Cabeceras:** como en las rutas de los proyectos, `X-Forwarded-For` = IP de quien conecta con Caddy,
  y se eliminan `X-Real-IP`, `Forwarded`, `True-Client-IP` y `CF-Connecting-IP`. Test con un destino que
  devuelve lo que recibe.
- **El destino nunca puede ser Launchpad:**
  - Zod (API) y CHECK (BD) rechazan IPs literales, `api`, `web`, `worker`, `postgres`, `redis`, `caddy`,
    `localhost` y los prefijos `launchpad`, `lp-` y `ld-`;
  - el worker comprueba además, al aplicar, que el nombre existe en la red de la ruta y en ninguna otra
    red de Caddy. Test con un contenedor señuelo en la red de control con el mismo alias: la ruta se retira.
- **Propiedad:** el worker solo toca una red `launchpad-ext-*` con sus etiquetas (`launchpad.managed`,
  rol `ext-network` y su nombre). Una red con ese nombre que no sea suya no se toca (test).
- **El secreto de app-externa no sale de app-externa:** Launchpad enruta a su proxy, que sigue añadiendo
  `X-app-externa-Proxy-Auth` y sus cabeceras de seguridad. Launchpad no guarda `TRUSTED_PROXY_SECRET`.
- **Borrado sin dejar rutas colgadas:** solo con un `deleted` en la auditoría para ese id. Mutación (borrar
  huérfanas sin mirarlo, o con el `deleted` de otra ruta): falla el test.
- **Mutaciones comprobadas:**
  - en el worker: sin la IP fija, sin `isolated`, sin comprobar las otras redes de Caddy, sin el choque con
    proyectos, reescribiendo siempre la ruta, sin cabeceras de proxy y sin `flush_interval`;
  - en la API: sin el cerrojo de subdominios, sin la comprobación en cada sentido y borrado sin auditoría;
  - en shared: sin el prefijo `lp-`, sin el rechazo de IPs y sin la lista de nombres.

  Cada una hace fallar al menos un test. La de `flush_interval` solo la detecta la aserción del JSON: el
  test de streaming pasa igual (ver `architecture.md`).

- **Publicación del 443 (`LP_HTTPS_BIND`):** en la VM, `10.0.0.10`, nunca `0.0.0.0` (Tailscale escucha en
  su IP:443 y arranca antes que Docker). Test del compose con el valor por defecto y con la IP privada.
  `docker-compose.prod.fallback-8443.yml` añade el 8443 solo durante el corte.

## Apps completas (Fase 9)

- **Build target:**
  - El nombre de etapa se valida con `STAGE_NAME_REGEX` en Zod, en un CHECK de la BD y otra vez en el worker.
    No puede empezar por `-` ni por `.`.
  - Va como valor propio de `--target`, antes de `--`, en un `spawn` sin shell.
  - El worker comprueba que la etapa existe en el Dockerfile clonado antes de construir.
- **Release command, lo que se ejecuta:** el comando del admin, en un contenedor con la imagen de release.
  - El comando es una lista JSON de argumentos (máximo 32, sin caracteres de control) **sin shell**, con un
    CHECK en la BD (`jsonb_typeof = 'array'`).
  - `buildReleaseContainerSpec` pasa por `assertSafeSpec`: sin capacidades, `no-new-privileges`, sin puertos,
    sin montajes, límites, solo la red del proyecto. La de su BD (`ld-*`) se conecta aparte.
  - Se rechaza una imagen de release que corra como root, como en la app.
- **Release command, salida y ciclo de vida:**
  - Cada línea pasa por el ocultador con las variables runtime **y** la URL y la contraseña de la BD
    gestionada; el `LogSink` del deploy solo conoce las variables del proyecto. Las líneas se cortan a partir
    de 5000.
  - El contenedor se borra siempre (`finally`). Si queda alguno (el worker murió durante el release), lo
    retira `removeStaleContainers`.
- **Riesgos que Launchpad no puede evitar:**
  - Las migraciones no se deshacen: el rollback avisa, pero no las revierte.
  - Con `zero-downtime`, dos versiones conviven contra la misma BD; la estrategia `recreate` lo evita a cambio
    de un corte breve.
  - Un secreto que el migrador transforme (por ejemplo, codificado) no se oculta.
  - El contenedor de release tiene salida a Internet por la red del proyecto, como la app (la regla DNAT sigue
    aplazada).
- **Límites:** rango general en Zod y en la BD. Los topes de la VM (`APP_MAX_*`) los aplica el worker, que no
  se fía de la BD. El contenedor de release usa los mismos límites que la app.
- **Mutaciones comprobadas.** Cada una hace fallar al menos un test:
  - quitar `--target`;
  - no comprobar que la etapa existe;
  - ignorar el código de salida del release;
  - quitar el timeout;
  - no conectar la red de la BD;
  - no ocultar la salida del release;
  - ejecutar el release en el rollback o al «Aplicar»;
  - crear el contenedor nuevo antes del release;
  - ignorar los límites del proyecto;
  - con «recrear», no parar la versión anterior;
  - con «recrear», no volver a arrancarla si falla;
  - no marcar «pendiente de aplicar».

## BD gestionada con pgvector (Fase 9d)

- Catálogo cerrado de imágenes (`MANAGED_DB_FLAVORS`): cada tipo con su imagen fijada por digest (índice multi-arch,
  lo comprueba un test con `imagetools`), su usuario postgres y su versión mayor. El worker no se fía de la BD:
  solo ejecuta una imagen del repositorio de su tipo, con digest y de la misma mayor (`isAllowedDbImage`), y con el
  usuario de ese tipo (`assertSafeDbSpec` rechaza otro usuario y root).
- La imagen de pgvector (Debian) mantiene las mismas garantías que la alpine: uid 999, raíz de solo lectura,
  tmpfs, sin capacidades, `no-new-privileges`, solo su red interna y su volumen.
- `vector` la crea el superusuario por el socket local; el rol de la app sigue sin privilegios (no puede borrarla
  ni actualizarla). Las actualizaciones de la extensión las hace el worker tras «Actualizar».
- Restaurar e importar siguen haciéndose con el rol de la app. Solo se omiten las entradas `COMMENT - EXTENSION`
  (con `pg_restore --use-list`, calculada en el tmpfs del contenedor) o las líneas `COMMENT ON EXTENSION` (SQL
  plano): sin eso, la copia de una BD con pgvector no se podría restaurar (ni la copia previa automática).
- Mutaciones comprobadas (cada una hace fallar al menos un test): uid de la alpine con pgvector; no crear `vector`;
  «actualización disponible» comparando con la imagen por defecto; actualizar con la imagen del otro tipo; aceptar
  un tipo desconocido; aceptar una imagen fuera del catálogo de su tipo; digest de un manifiesto de una sola
  arquitectura; no ejecutar `ALTER EXTENSION vector UPDATE`; restaurar sin omitir los comentarios de extensiones.
- **Órdenes con stdin que no se cuelgan (fix del CI de la 9d).** Una orden que termina sin leer toda su entrada
  (`pg_restore --list` lee la cabecera y sale) dejaba el envío esperando un `drain` para siempre en el Docker de
  Linux (reproducido en dind también con el código de la Fase 7; en el CI salió en x64 y arm64). Ahora `execIn` deja
  de enviar en cuanto el proceso ha terminado, tiene un plazo TOTAL (envío + salida) con `ExecTimeoutError`, y toda
  lectura del índice de un dump tiene su plazo propio (60 s + 1 s cada 5 MB): si algo no termina, error claro y la BD
  sin tocar (la lista de restauración se calcula antes de vaciarla). Mutaciones: sin detectar el fin del proceso,
  la importación de varios MB falla a los 62 s con «No se pudo leer el índice del dump…; no se ha tocado la BD» (en
  vez de colgarse 180 s); sin el plazo total, el test de `exec-timeout.test.ts` se queda colgado y falla.

## Limpieza de imágenes (Fase 8b)

- El worker solo lista y borra imágenes con la etiqueta `launchpad.project` (la pone él al construir). Una
  imagen ajena, aunque se llame `launchpad/*`, no se toca (test de integración).
- Borra por tag y sin `force`: nunca una imagen que use un contenedor (Docker responde 409 y se reintenta
  más tarde; test con un contenedor real) ni otras etiquetas que compartan la imagen.
- Nunca borra la imagen de un deploy en curso o en marcha, ni la que usaría «Arrancar». Mutaciones:
  quitar la regla de los deploys activos → 7 tests fallan; contar filas en vez de imágenes distintas →
  1 falla. La recomprobación en la BD justo antes de borrar (carrera con un rollback recién encolado)
  **no la detecta ningún test**: es defensa en profundidad para una ventana que los tests no reproducen.
- La caché de BuildKit no se toca por defecto (es común al host).

## Pendiente para la Fase 8 (en la VM)

Preparado en `infra/vm/phase8-isolation-check.sh`, **no ejecutado** (sin acceso a la VM, por decisión):

- Reglas `iptables -I INPUT -i lp-+ -j DROP`: las apps no llegan a los servicios del host.
  **Comprobado en dind:** sin la regla, una app llegaba al dockerd del host por la pasarela de su red;
  con ella, no.
- `iptables -I INPUT -i ld-+ -j DROP`: tampoco por la red de su BD gestionada (ver «Hueco corregido» en
  la sección de PostgreSQL gestionado). Comprobado en dind con el script de la guía.
- `iptables -I DOCKER-USER -i lp-+ -d 169.254.0.0/16 -j DROP`: metadatos de Oracle.
- `iptables -I DOCKER-USER -i lp-+ -d 10.201.0.0/24 -j DROP`: refuerzo de la red de control.
- Que las reglas sobreviven a reinicios de Docker y de la VM.
- Que el Postgres y el Redis de producción no publican puertos y están en una red sin apps.
- `iptables -I DOCKER-USER -i lp-+ -m conntrack --ctstate DNAT -j DROP` (Fase 5): las apps no llegan a
  los puertos publicados de otros contenedores de la VM. Comprobado en dind; probarla en la VM y revisar
  que no corta nada de app-externa ni servicio-c (llamadas por dominio público).
- Que las bases de datos de la VM no publican puertos, o solo en `127.0.0.1` (el script lo lista). app-externa
  usará una BD gestionada de la Fase 7; no se abre acceso al host.
