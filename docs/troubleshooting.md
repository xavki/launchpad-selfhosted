# Solución de problemas

Busca el mensaje que ves, o ve a su apartado: [arranque](#arranque) · [certificado y dominio](#certificado-y-dominio) ·
[acceso al panel](#acceso-al-panel) · [un despliegue falla](#un-despliegue-falla) ·
[una app no responde](#una-app-no-responde) · [webhooks](#webhooks) · [bases de datos](#bases-de-datos-y-copias) ·
[`MASTER_KEY`](#no-se-pudo-descifrar) · [disco lleno](#disco-lleno) · [tras un reinicio](#después-de-reiniciar-el-servidor)

**Lo primero, siempre.** En el servidor:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
lp ps                               # ¿están los seis en marcha?
lp logs --tail 50 api worker
docker logs --tail 50 launchpad-caddy
df -h /                             # ¿queda disco?
```

Si el fallo es de un despliegue, el motivo está al final de su log, en el panel.

## Arranque

| Lo que ves                                            | Qué pasa y cómo se arregla                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `permission denied … docker.sock`                     | Tu usuario no está en el grupo `docker`. Añádelo ([cómo](https://docs.docker.com/engine/install/linux-postinstall/)) y vuelve a entrar en la sesión.         |
| `falta en el .env (ver docs/install.md)`              | Falta `LP_BASE_DOMAIN` o `POSTGRES_PASSWORD`, o estás fuera de `/opt/launchpad`.                                                                             |
| Un error que menciona `gw_priority`                   | Docker Compose es antiguo: hace falta 2.33.1 o posterior.                                                                                                    |
| `address already in use`                              | Otro programa usa el 443. Míralo con `sudo ss -ltnp 'sport = :443'`. Páralo, o [cambia el puerto o la dirección](configuration.md#puerto-y-dirección-caddy). |
| `Pool overlaps with other one on this address space`  | Otra red de Docker ocupa `10.201.0.0/24`. Búscala con las órdenes de [Requisitos](install.md#1-requisitos) y bórrala si no la usas (`docker network rm …`).  |
| `Configuración de entorno inválida:` y una lista      | Esas variables del `.env` tienen un valor que no vale. El mensaje dice cuáles y por qué. Corrígelas y `lp up -d`.                                            |
| `lp-caddy: …`                                         | Lo mismo, en Caddy: `LP_BASE_DOMAIN inválido` (en minúsculas y sin `https://`), `LP_ACME_EMAIL inválido`, `falta CLOUDFLARE_API_TOKEN`…                      |
| `password authentication failed for user "launchpad"` | Cambiaste `POSTGRES_PASSWORD` después de la primera instalación. Vuelve a poner la de antes, o [cámbiala bien](configuration.md#obligatorias).               |
| `relation "…" does not exist`                         | Faltan las migraciones: `lp run --rm api node db/dist/migrate.mjs` y después `lp up -d`.                                                                     |
| `No se puede conectar con la Admin API de Caddy`      | El worker espera a Caddy y se reinicia hasta que contesta. Si no para, el problema está en Caddy: mira su log.                                               |
| `lp build` se corta con `Killed` o `exit code: 137`   | Falta memoria. Construye de una en una (`for s in caddy api worker web; do lp build "$s"; done`) o [añade swap](#falta-memoria).                             |

## Certificado y dominio

### El certificado no se emite

```bash
docker logs launchpad-caddy 2>&1 | grep -Ei 'error|certificate' | tail -20
```

| El log dice…                                      | Qué hacer                                                                                                                                                                                                                                |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timed out waiting for record to fully propagate` | Cloudflare tarda en publicar el registro de comprobación. Caddy espera hasta 10 minutos y reintenta solo: dale tiempo. Si se repite durante horas, comprueba que el servidor llega al DNS de Cloudflare: `nslookup example.com 1.1.1.1`. |
| `expected 1 zone, got 0 for …`                    | El token no ve tu zona. Al crearlo, en _Zone Resources_ hay que elegir **tu** dominio. Mira también que `LP_BASE_DOMAIN` esté bien escrito.                                                                                              |
| `got error status: HTTP …` (400, 401 o 403)       | El token está mal copiado, ha caducado o no puede editar el DNS. Crea otro con la plantilla _Edit zone DNS_.                                                                                                                             |
| `rateLimited`                                     | Has pedido demasiados certificados reales: Let's Encrypt da cinco iguales cada 7 días. El mensaje suele decir cuándo reintentar. Mientras tanto, prueba con `LP_TLS_MODE=staging`.                                                       |
| `urn:ietf:params:acme:error:caa`                  | Tu dominio tiene un registro CAA que no autoriza a Let's Encrypt. Añade `0 issue "letsencrypt.org"` y, si ya hay alguno de tipo `issuewild`, también `0 issuewild "letsencrypt.org"`.                                                    |

Después de cambiar el `.env`: `lp up -d caddy`. El token nunca aparece en los logs.

**Avisa de que el certificado no es de confianza.** Si el emisor lleva `(STAGING)`, sigues con el de pruebas: haz el
[paso 7 de la instalación](install.md#7-pasar-al-certificado-real).

**Caducó y no se renovó.** Se renueva solo unos 30 días antes, con el mismo token. Si el token caducó, crea otro, ponlo en el
`.env` y `lp up -d caddy`.

### El panel no abre desde fuera

En este orden:

1. **¿Has escrito `https://`?** El puerto 80 no se usa: `http://launchpad.example.com` no responde ni redirige. Y
   `example.com`, sin nada delante, no es de Launchpad.
2. **¿El DNS apunta a tu servidor?** Desde tu ordenador, `nslookup launchpad.example.com 1.1.1.1` debe dar su IP. Si da otra,
   seguramente el registro tiene el proxy de Cloudflare activado: ponlo en _DNS only_.
3. **¿Funciona dentro del servidor?** Deberías ver `{"status":"ok"}`:

   ```bash
   curl -sSk --resolve launchpad.example.com:443:127.0.0.1 https://launchpad.example.com/api/health
   ```

   Si sale `alert internal error`, todavía [no hay certificado](#el-certificado-no-se-emite). Con cualquier otro error, vuelve a
   [Arranque](#arranque). Si usas `LP_HTTPS_BIND`, cambia `127.0.0.1` por esa IP.

4. **¿Está abierto el 443?** Si dentro funciona y desde fuera se queda esperando, falta abrirlo en el firewall de tu proveedor
   (_Security Group_, _Security List_, _Firewall_…): TCP 443, desde cualquier origen.
5. **¿Escucha donde toca?** `docker port launchpad-caddy` enseña la IP y el puerto publicados.

## Acceso al panel

| Lo que ves                                      | Qué pasa y cómo se arregla                                                                                                                                                                    |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| «Origen no permitido»                           | La dirección con la que abres el panel no es la configurada. Pasa al cambiar de puerto, o en local, si faltan [las tres direcciones](configuration.md#puerto-y-dirección-caddy) en el `.env`. |
| «Petición con sesión sin origen verificable»    | Una extensión o un proxy de tu navegador oculta de dónde viene la petición. Prueba en una ventana sin extensiones.                                                                            |
| «Usuario o contraseña incorrectos»              | ¿La has olvidado? [Ponle otra](usage.md#tu-contraseña) desde el servidor.                                                                                                                     |
| «Demasiados intentos. Reintenta en N segundos.» | Cinco intentos por minuto. Espera.                                                                                                                                                            |
| Entras y vuelve a salir la pantalla de acceso   | El navegador no guarda la sesión porque estás en `http://`. Solo funciona con HTTPS o con `*.localhost`.                                                                                      |
| «Launchpad no responde (502)…»                  | La API está parada o reiniciándose. Si no se pasa en un minuto: `lp ps` y `lp logs --tail 50 api`.                                                                                            |
| «Error interno del servidor»                    | El detalle está en `lp logs --tail 50 api`.                                                                                                                                                   |
| «La cola no está disponible…»                   | Redis no responde: `lp ps` y `lp logs --tail 50 redis`. Si acaba de volver, puede tardar hasta dos minutos en aceptar trabajos.                                                               |

## Un despliegue falla

Si había una versión en marcha, sigue publicada. Lee el final del log, que incluye lo último que imprimió tu app:

| Mensaje                                                   | Qué hacer                                                                                                                                                                                                           |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| «No se pudo clonar el repositorio. ¿Existe, es público…?» | Revisa la URL y la rama. Si es privado, [guarda un token](usage.md#repos-privados).                                                                                                                                 |
| «No se pudo clonar el repositorio privado…»               | El token ha caducado, no incluye ese repo o le falta _Contents: Read-only_.                                                                                                                                         |
| «No se reconoce el tipo de proyecto…»                     | En la raíz no hay `Dockerfile`, `package.json` ni `index.html`. Añade un `Dockerfile`.                                                                                                                              |
| «package.json no tiene script "start"… ni "build"…»       | Añade uno de los dos, o un `Dockerfile`.                                                                                                                                                                            |
| «El build de la imagen falló (código N)»                  | Lo dicen las líneas anteriores del log. Prueba el mismo build en tu ordenador.                                                                                                                                      |
| … con `Killed` o `exit code: 137`                         | [Falta memoria](#falta-memoria).                                                                                                                                                                                    |
| … con `no space left on device`                           | [Disco lleno](#disco-lleno).                                                                                                                                                                                        |
| … con `toomanyrequests`                                   | Docker Hub limita las descargas de imágenes por IP. Espera unas horas y despliega otra vez.                                                                                                                         |
| «Tiempo máximo del deploy superado»                       | Sube [`BUILD_TIMEOUT_MINUTES`](configuration.md#worker-despliegues).                                                                                                                                                |
| «La imagen se ejecuta como root…»                         | Añade al final de tu `Dockerfile` un usuario sin privilegios: `USER node` en las imágenes de Node, `USER 1000` en otras. Los ficheros que la app tenga que escribir deben ser suyos (`COPY --chown=node:node . .`). |
| «El Dockerfile no tiene la etapa "…"»                     | El nombre de _Avanzado_ no coincide con ninguno de tu `Dockerfile`. El mensaje enseña los que hay.                                                                                                                  |
| «El release command falló (código N)»                     | Falló tu migración. Su salida está justo encima.                                                                                                                                                                    |
| «La versión nueva no está lista: …»                       | Mira la tabla siguiente.                                                                                                                                                                                            |
| «Los límites del proyecto (…) superan los topes…»         | Baja los del proyecto o sube [`APP_MAX_CPUS` y `APP_MAX_MEMORY_MB`](configuration.md#worker-límites-de-las-apps).                                                                                                   |
| «El subdominio "…" no es válido o está reservado»         | Cámbialo: es de Launchpad o está en `RESERVED_SUBDOMAINS`.                                                                                                                                                          |
| «El worker se detuvo durante…»                            | Se reinició Launchpad o el servidor. Despliega otra vez.                                                                                                                                                            |
| «Error interno del worker»                                | El detalle está en `lp logs --tail 100 worker`.                                                                                                                                                                     |

**Se queda «En cola».** Se despliega de uno en uno: puede haber otro delante. Si no, el worker está parado:
`lp logs --tail 50 worker`. Si `docker ps` tampoco contesta, se ha quedado colgado Docker. `sudo systemctl restart docker` lo
arregla, pero reinicia **todos** los contenedores del servidor; después, [comprueba el firewall](#después-de-reiniciar-el-servidor).

### La versión nueva no está lista

| Mensaje                                                    | Qué hacer                                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| «La app no respondió por HTTP en 60 s»                     | Tu app escucha en otro puerto o solo en `localhost`. Tiene que usar el de la variable `PORT` y escuchar en `0.0.0.0`.                                                                                                                                   |
| «El healthcheck no pasó en 60 s»                           | Mira, por este orden: que la app escuche en el puerto de `PORT`; que la _Ruta del healthcheck_ responda 2xx o 3xx sin iniciar sesión; y que no tarde más en arrancar (si es así, sube [`HEALTH_TIMEOUT_SECONDS`](configuration.md#worker-despliegues)). |
| Lo mismo, con un `HEALTHCHECK` en tu `Dockerfile`          | La orden tiene que existir dentro de la imagen: `curl`, por ejemplo, no viene en las `alpine`.                                                                                                                                                          |
| «El contenedor se detuvo al arrancar (código de salida N)» | La app se cierra sola. El log enseña sus últimas líneas: lo normal es que falte una variable o que no llegue a su base de datos.                                                                                                                        |
| «El contenedor se reinició N vez/veces mientras arrancaba» | Lo mismo, en bucle. Si el log no enseña ningún error, prueba a [darle más memoria](usage.md#límites-de-cpu-y-memoria).                                                                                                                                  |

## Una app no responde

| Lo que ves                                                        | Qué significa                                                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **404**, «No hay ninguna aplicación publicada en esta dirección.» | Ningún proyecto usa ese subdominio, o el suyo no se ha desplegado nunca. Mira también si lo cambiaste.             |
| **503**, «Aplicación detenida»                                    | El proyecto está parado. Pulsa **Arrancar**.                                                                       |
| **502**, sin texto                                                | La dirección es buena, pero la app no contesta. Sigue leyendo.                                                     |
| Cualquier otra página de error                                    | Es de tu app: **Ver logs en directo**, en su proyecto.                                                             |
| La app de un proyecto que ya has borrado                          | Espera a que acabe el despliegue que haya en marcha. Si sigue: [quita los restos](#restos-de-un-proyecto-borrado). |

Causas de un **502**, de más a menos habitual:

- **La app se ha caído.** En _Monitorización_ verás los reinicios y la «Última caída». Con «Sin memoria…», súbele el límite.
- **Solo escucha en `localhost`.** El despliegue sale bien y la web da 502: la comprobación se hace desde dentro del
  contenedor y las visitas llegan desde fuera. Haz que escuche en `0.0.0.0`.
- **Escucha en un puerto fijo.** El _Puerto interno_ del proyecto tiene que ser ese mismo. Cámbialo y despliega.
- **Se está desplegando** con la estrategia _Recrear_: vuelve sola al terminar.
- **Falta su contenedor**, por ejemplo tras recuperar una copia en otro servidor. Pulsa **Desplegar**.

**Una app no llega a otra app ni a un servicio del servidor.** Es a propósito: están aisladas
([qué hace cada regla](install.md#qué-hace-cada-regla)). Para una base de datos, usa una
[gestionada](usage.md#bases-de-datos).

**Los WebSockets se cortan de vez en cuando.** Pasa cada vez que cambia una ruta de cualquier app, por ejemplo al desplegar. El
cliente tiene que reconectar.

### Restos de un proyecto borrado

La limpieza de un proyecto espera a que acabe el despliegue que haya en marcha. Si no hay ninguno y su app sigue ahí pasados
unos minutos, es que PostgreSQL, Docker o Caddy no respondían. El log del worker lo repite cada poco: `recursos de proyectos
inexistentes`. Se termina a mano:

1. Quita su dirección. Las de los demás vuelven solas en unos segundos:

   ```bash
   lp restart caddy
   ```

2. Busca qué proyectos borrados conservan contenedores. Si no sale ninguno, ya está:

   ```bash
   for id in $(docker ps -a --filter label=launchpad.managed=true --format '{{.Label "launchpad.project"}}' | sort -u); do
     lp exec -T postgres psql -U launchpad -d launchpad -Atc \
       "SELECT '$id' WHERE NOT EXISTS (SELECT FROM project WHERE id = '$id')"
   done
   ```

3. Con cada identificador que salga. **Si tenía base de datos, su copia final puede no haberse hecho:** la segunda línea la hace.

   ```bash
   ID=pega-aquí-el-identificador
   docker exec lp-db-$ID pg_dump -U app -Fc app > final.dump     # solo si tenía base de datos
   docker rm -f $(docker ps -aq --filter label=launchpad.project=$ID)
   ```

   Los datos siguen también en el volumen `lp-dbdata-` seguido del identificador. Bórralo con `docker volume rm` cuando ya no
   los quieras. Sus dos redes también se quedan, y no molestan.

## Webhooks

En GitHub, _Settings → Webhooks_ → tu webhook → _Recent Deliveries_ enseña cada envío y su respuesta. En el panel, _Últimas
entregas_ dice qué se hizo con él.

### El webhook responde 401

`Firma no válida`: el secreto de GitHub no es el que tiene Launchpad.

1. Pulsa **Rotar secreto** (o **Generar secreto**) en el panel y cópialo: solo se enseña una vez.
2. En GitHub, edita el webhook, pega el secreto nuevo y comprueba que la _Payload URL_ es la que enseña el panel. Si borraste
   y volviste a crear el proyecto, ha cambiado.
3. En _Recent Deliveries_, pulsa **Redeliver**. Deberías ver `200` o `202`.

¿Dan 401 los webhooks de **todos** los proyectos a la vez? Entonces ha cambiado la
[`MASTER_KEY`](#no-se-pudo-descifrar).

### Otras respuestas

| GitHub enseña…                   | Qué pasa                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| No conecta, o se agota el tiempo | GitHub no llega a tu servidor: [El panel no abre desde fuera](#el-panel-no-abre-desde-fuera).                 |
| Un error de certificado (SSL)    | Sigues con el certificado de pruebas: [pasa al real](install.md#7-pasar-al-certificado-real).                 |
| `415`                            | El _Content type_ tiene que ser `application/json`.                                                           |
| `429`                            | Demasiadas entregas en un minuto. Espera y pulsa **Redeliver**.                                               |
| `503`                            | Launchpad estaba ocupado o reiniciándose. Pulsa **Redeliver**: se atiende como si fuera nueva.                |
| `200`, pero no se despliega nada | Mira _Últimas entregas_: otra rama, repositorio distinto, proyecto parado o despliegues automáticos en pausa. |

## Bases de datos y copias

| Lo que ves                                                                | Qué pasa y cómo se arregla                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| «Esta base de datos perdió sus datos el…»                                 | Se borró su volumen de Docker o cambiaste de servidor, y se ha creado de nuevo **vacía**; o falló una restauración y no se pudo deshacer. En _Copias de seguridad_, elige una y pulsa **Restaurar**. Las copias diarias anteriores no se borran hasta que lo hagas. |
| «La base de datos no está disponible: se está…»                           | Hay otra operación en marcha: espera. Si el worker se reinició a la mitad, la termina o la deshace él solo al volver.                                                                                                                                               |
| «No se pudo restaurar: … Se intenta volver a la copia previa.»            | La carga falló y todavía no se ha podido deshacer. Espera unos minutos: acaba con los datos de antes, o con un aviso que dice qué copia restaurar.                                                                                                                  |
| «Se están reemplazando los datos…»                                        | Se está restaurando o importando. Despliega cuando acabe.                                                                                                                                                                                                           |
| «No hay espacio para la copia…» o «…para importar el dump…»               | [Disco lleno](#disco-lleno).                                                                                                                                                                                                                                        |
| «Es un dump en SQL plano…» o «No parece un dump de PostgreSQL…»           | Solo se importa el formato `-Fc`: [cómo convertirlo](usage.md#importar-una-base-de-datos).                                                                                                                                                                          |
| «El dump es de PostgreSQL N…» o «El dump lo generó un pg_dump más nuevo…» | Solo se importan dumps hechos con `pg_dump` 17 o anterior. Si tu base de datos es la 17, repítelo con un `pg_dump` 17. Si es más nueva, no se puede importar.                                                                                                       |
| «El dump no puede superar N MB»                                           | Sube [`IMPORT_MAX_MB`](configuration.md#api).                                                                                                                                                                                                                       |
| «Falta MASTER_KEY en el entorno de la API»                                | Pon la `MASTER_KEY` en el `.env` y `lp up -d api worker`.                                                                                                                                                                                                           |
| La app no encuentra `DATABASE_URL`                                        | Pulsa **Aplicar** en _Variables de entorno_, o despliega: la URL no llega sola a una app en marcha.                                                                                                                                                                 |
| La app dice que el servidor no admite SSL                                 | Quita el SSL de su configuración: la conexión no sale del servidor.                                                                                                                                                                                                 |

## No se pudo descifrar

Los mensajes `No se pudo descifrar…` y `¿MASTER_KEY distinta…?` significan que la `MASTER_KEY` del `.env` no es la que cifró
esos datos.

- **Si tienes la buena** (en tu gestor o en una [copia externa](backups.md#copia-externa)), ponla en el `.env` y
  `lp up -d api worker`. Todo vuelve a funcionar.
- **Si la has perdido**, esos secretos no se recuperan. Pon una nueva y, en cada proyecto, escribe otra vez sus variables,
  reemplaza el token de GitHub, rota el secreto del webhook y rota la contraseña de la base de datos. Los datos de las bases
  de datos no se pierden: no van cifrados con ella.

Para cambiarla a propósito, sin perder nada: [Cambiar la MASTER_KEY](configuration.md#cambiar-la-master_key).

## Disco lleno

Se nota en mensajes como `no space left on device`, «No queda espacio en el disco del servidor» o «No hay espacio para la
copia…». Mira qué ocupa con `df -h /` y `docker system df`, y libera en este orden:

```bash
docker builder prune          # caché de builds: es de todo el servidor; los siguientes tardarán más
docker image prune            # imágenes sin nombre que dejan las actualizaciones
```

> **No uses `docker image prune -a` ni `docker system prune -a`:** borran las versiones anteriores de tus apps, a las que
> puedes volver. Y nunca `docker volume prune`: ahí están los datos.

- En cada proyecto, borra las copias manuales que ya no necesites: no caducan.
- Para que no se repita, pon `BUILD_CACHE_MAX_AGE_HOURS=168` y, si hace falta, baja `IMAGES_KEEP_PER_PROJECT`
  ([limpieza](configuration.md#worker-limpieza)).

Después, `lp up -d` y `lp ps`: los seis contenedores deben estar en marcha. Launchpad no avisa cuando el disco se va llenando;
la página _Servidor_ lo enseña.

### Falta memoria

Los builds no tienen tope y son lo que más memoria pide. Si el servidor tiene poca, añade swap (aquí, 2 GB):

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h                       # la línea Swap ya no es 0
```

## Después de reiniciar el servidor

Launchpad y las apps vuelven solos; las que paraste siguen paradas. Comprueba que las reglas del firewall también han vuelto:

```bash
lp ps
sudo sh infra/host/launchpad-iptables.sh status      # cinco reglas, o más
```

Si no salen, `sudo systemctl restart launchpad-iptables.service`. Si no instalaste ese servicio,
`sudo sh infra/host/launchpad-iptables.sh add` y [haz que se repita solo](install.md#6-firewall).

**`isolation-check.sh` no acaba en `0 fallos`.** Casi siempre faltan reglas. Vuelve a ponerlas con `add` y repite. Si usas
`firewalld` o el modo `nftables` de Docker, lee [Qué no cubren](install.md#qué-no-cubren).

## Rutas externas y alertas

| Lo que ves                                       | Qué hacer                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| «"…" no está conectado a la red launchpad-ext-…» | Falta añadir la red en el compose de tu servicio, o el nombre del contenedor no es ese (`docker ps`). [Los pasos](usage.md#rutas-externas). |
| «"…" también existe en otra red de Caddy…»       | El nombre coincide con otro contenedor. Dale un alias propio en esa red y úsalo como destino.                                               |
| «El subdominio lo usa el proyecto …»             | Cambia uno de los dos.                                                                                                                      |
| Una alerta dice «no enviada a Discord»           | Falta `DISCORD_WEBHOOK_URL`, o Discord no la acepta porque borraste el webhook. Ponla y `lp up -d --no-deps worker`.                        |

## Pedir ayuda

Abre un [issue](https://github.com/xavki/launchpad-selfhosted/issues) con la versión (`git describe --tags --always`), la de Docker
(`docker version`), lo que hiciste y el mensaje exacto. **Revisa los logs antes de pegarlos**: quita dominios, IPs y cualquier
dato tuyo. No pegues nunca el `.env`.

Si crees que es un fallo de seguridad, no lo publiques: sigue [SECURITY.md](../SECURITY.md).
