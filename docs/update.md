# Actualizar Launchpad

Tus apps siguen en marcha mientras se actualiza, pero hay un corte breve. Al sustituir Caddy, que recibe todas las visitas,
las apps responden 404 hasta que el worker le devuelve sus rutas: lo hace al arrancar y lo repite cada medio minuto. Hazlo
sin despliegues ni copias en curso.

Antes de empezar, lee en el [CHANGELOG](../CHANGELOG.md) qué cambia y si la versión pide algún paso más.

## 1. Qué versión tienes y cuál hay

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
git describe --tags --always                # la tuya, p. ej. v1.0.0
git fetch --tags && git tag --sort=-v:refname | head -5    # las últimas publicadas
```

## 2. Guardar lo que hay

Si no tienes una [copia externa](backups.md#copia-externa) reciente, hazla ahora. Además, esto prepara la vuelta atrás:

```bash
install -d -m 700 ~/copias-launchpad
lp exec -T postgres pg_dump -U launchpad -Fc launchpad > ~/copias-launchpad/antes-de-actualizar.dump
git rev-parse HEAD > ~/copias-launchpad/version-anterior
for s in caddy api worker web; do docker tag launchpad-$s:prod launchpad-$s:anterior; done
ls -l ~/copias-launchpad
```

Deberías ver `antes-de-actualizar.dump` y `version-anterior`, ninguno vacío.

## 3. Actualizar

Cambia `v1.0.0` por la versión a la que vas:

```bash
git checkout v1.0.0 &&
  sudo sh infra/host/launchpad-iptables.sh add &&
  lp pull postgres redis && lp build --pull &&
  lp stop -t 120 worker &&
  lp run --rm api node db/dist/migrate.mjs &&
  lp up -d --wait && echo HECHO
```

- **Si al final no pone `HECHO`, algo ha fallado** y lo que venía después no se ha ejecutado. Haz el [paso 5](#5-volver-a-la-versión-anterior)
  antes de volver a intentarlo. Hasta `lp stop`, tus apps y el panel siguen como estaban.
- `lp stop -t 120` espera hasta dos minutos al despliegue o la copia que haya en curso.
- El firewall se repite porque una versión puede traer reglas nuevas. Hacerlo de más no estropea nada. Con un puerto
  distinto del 443: `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh add`.
- `lp pull` y `--pull` traen también los parches de Postgres, Redis y las imágenes base.
- Con poca memoria, construye de una en una: `for s in caddy api worker web; do lp build --pull "$s"; done`.

Si instalaste el [servicio del firewall](install.md#6-firewall), actualiza también su copia del script. Si no, al reiniciar
el servidor volverían las reglas antiguas:

```bash
sudo install -m 750 -o root -g root infra/host/launchpad-iptables.sh /usr/local/sbin/launchpad-iptables.sh
```

## 4. Comprobar

```bash
git describe --tags
lp ps
sudo sh infra/host/isolation-check.sh
```

Deberías ver la versión nueva, los seis contenedores en marcha (`healthy`, salvo el `worker`) y `0 fallos` al final de la
última orden. Entra en el panel y abre una de tus apps.

¿Algo no va? `lp logs --tail 50 api worker caddy`, la [solución de problemas](troubleshooting.md) y, si hace falta, el paso
siguiente.

Cada actualización deja imágenes antiguas sin nombre. Se quitan con `docker image prune`. **No añadas `-a`**: borraría
también las versiones anteriores de tus apps, a las que puedes volver desde el panel.

## 5. Volver a la versión anterior

Usa las imágenes que guardaste en el paso 2, así que no hay que construir nada:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
docker image inspect launchpad-{caddy,api,worker,web}:anterior > /dev/null &&
  git checkout "$(cat ~/copias-launchpad/version-anterior)" &&
  for s in caddy api worker web; do docker tag launchpad-$s:anterior launchpad-$s:prod; done &&
  lp stop worker && lp up -d --no-build --wait && echo HECHO
```

El worker se queda parado hasta el final, y no arranca solo ni reiniciando el servidor: si no pone `HECHO`, repítelo.

**¿Y la base de datos?** Lo normal es que no haya que tocarla. La migración de la 1.0.0 solo añade dos columnas que las
versiones anteriores ignoran. Si una versión futura obliga a restaurarla, lo dirá su CHANGELOG; entonces, después de la
orden anterior:

```bash
lp stop api worker
lp exec -T postgres pg_restore -U launchpad -d launchpad --clean --if-exists \
  < ~/copias-launchpad/antes-de-actualizar.dump
lp up -d --no-build
```

Se pierde lo que haya cambiado en Launchpad desde la copia: proyectos nuevos, variables, historial. Los datos de tus apps no
están ahí y no se tocan.

## Al pasar a la 1.0.0 desde una versión anterior

- **Firewall.** Hay una regla nueva que cierra a los builds los metadatos de la nube. La añade el paso 3.
- **`.env`.** El que tienes sigue valiendo. Muchas líneas ya sobran, porque se deducen del dominio y de la contraseña de
  Postgres ([cuáles](configuration.md#las-que-se-deducen-solas)). Puedes dejarlas: si están, mandan. Si las quitas, espera a
  comprobar que todo va bien, porque la versión anterior las necesita para arrancar.
- **Importar una base de datos** solo admite ya el formato de `pg_dump -Fc`, no ficheros `.sql`
  ([cómo convertir uno](usage.md#importar-una-base-de-datos)).
- **Webs estáticas.** Si el repo tiene un `.dockerignore`, despliégala otra vez. La versión en marcha puede estar publicando
  también la carpeta `.git`, con todo su historial.

## Qué no se actualiza solo

- **Docker y el sistema.** Son tuyos. Después de actualizar Docker, comprueba las reglas:
  `sudo sh infra/host/launchpad-iptables.sh status`.
- **La versión mayor de Postgres.** No cambies `postgres:17-alpine` en el compose: un Postgres 18 no abre los datos de un 17.
- **Las bases de datos de tus apps.** Si la versión nueva de Launchpad trae un PostgreSQL 17 más reciente, en cada una
  aparece el botón **Actualizar**. Hace una copia antes.
- **Las apps.** Para que cojan las imágenes base al día, despliégalas de nuevo.
