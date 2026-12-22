# Copias de seguridad y recuperación

Launchpad copia solo las bases de datos de tus apps, y las guarda **en el mismo disco**. Si pierdes el servidor, pierdes
también esas copias. Para poder recuperarlo todo hace falta una [copia externa](#copia-externa) hecha por ti.

| Qué                                                                  | ¿Se copia solo?                   | Qué tienes que hacer                                             |
| -------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------- |
| Bases de datos gestionadas de tus apps                               | Sí, cada día, en el mismo disco   | Sacarlas del servidor con la [copia externa](#copia-externa)     |
| Base de datos de Launchpad: usuario, proyectos, historial, variables | No                                | Entra en la [copia externa](#copia-externa)                      |
| El `.env`, con la `MASTER_KEY`                                       | No                                | Entra en la copia externa y, además, en tu gestor de contraseñas |
| Imágenes de las apps y certificado HTTPS                             | No hace falta                     | Nada: se construyen y se piden de nuevo                          |
| Ficheros que una app escriba en su contenedor                        | No: se pierden en cada despliegue | Que la app los guarde en una base de datos o fuera               |

> Sin la `MASTER_KEY`, una copia no sirve del todo: las variables, los tokens de GitHub, los secretos de los webhooks y
> las contraseñas de las bases de datos están cifrados con ella.

## Copias automáticas de las bases de datos

- **Cuándo.** Cada día a las 03:00, hora de Madrid (es fija). Si a esa hora el servidor estaba apagado o la copia no se
  pudo hacer, se hace en cuanto se puede: se revisa cada hora.
- **Dónde.** En el volumen de Docker `launchpad_lp-backups`. Se ven, descargan y restauran en la página de cada proyecto,
  en _Copias de seguridad_.
- **Espacio.** Hace falta el doble de lo que ocupa la base de datos. Si no lo hay, la copia falla, lo dice el panel y salta
  una alerta.

| Tipo                                             | Cuánto se guarda    |
| ------------------------------------------------ | ------------------- |
| Diaria                                           | Las 7 últimas       |
| Manual (**Copia ahora**)                         | Hasta que la borres |
| Antes de restaurar, importar o actualizar        | 7 días              |
| Final, al borrar una base de datos o un proyecto | 30 días             |

Al terminar cada copia se comprueba que se puede leer, pero no se restaura de verdad. De vez en cuando, prueba una:
descárgala, crea un proyecto de prueba con una base de datos y usa **Importar un dump**.

Cómo restaurar o importar desde el panel: [Bases de datos](usage.md#bases-de-datos).

## Copia externa

Hazla con regularidad y siempre antes de tocar el servidor. No corta nada: las apps siguen en marcha.

**1. Reúne todo en una carpeta:**

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
install -d -m 700 ~/copias-launchpad
D=~/copias-launchpad/$(date +%F); mkdir -p "$D/bases-de-datos"
lp exec -T postgres pg_dump -U launchpad -Fc launchpad > "$D/launchpad.dump"
cp .env "$D/env"
git describe --tags --always > "$D/version"
docker run --rm -v launchpad_lp-backups:/b:ro -v "$D/bases-de-datos":/o busybox:1.37 \
  sh -c "cp -r /b/. /o/ && chown -R $(id -u):$(id -g) /o"
ls -lR "$D"
```

Deberías ver `env`, `version` y un `launchpad.dump` que no esté vacío. En `bases-de-datos`, un fichero `.dump` por cada
copia que enseña el panel (ninguno, si tus apps no usan bases de datos gestionadas).

**2. Cífrala.** Contiene todos tus secretos. Pide una contraseña nueva:

```bash
export GPG_TTY=$(tty)
tar czf - -C ~/copias-launchpad "$(date +%F)" \
  | gpg --symmetric --cipher-algo AES256 -o ~/launchpad-$(date +%F).tar.gz.gpg
```

> Guarda esa contraseña en tu gestor, **fuera del servidor**. Sin ella no podrás abrir la copia.

**3. Comprueba que se abre y que está completa:**

```bash
gpg -d ~/launchpad-$(date +%F).tar.gz.gpg | tar tzf -
```

Deberías ver los mismos ficheros que en el paso 1.

**4. Sácala del servidor.** Desde tu ordenador:

```bash
scp 'usuario@10.0.0.10:launchpad-*.tar.gz.gpg' .
```

**5. Borra la carpeta sin cifrar**, en el servidor: `rm -r "$D"`.

### Programarla

Un ejemplo para que se haga sola cada noche. Adáptalo: falta decirle adónde enviar la copia. El script está probado; la
línea de cron, no.

Guarda la contraseña de cifrado en un fichero que solo lea tu usuario (una línea, y también en tu gestor):

```bash
install -m 600 /dev/null ~/.launchpad-copia-clave
nano ~/.launchpad-copia-clave
```

Crea el script:

```bash
sudo tee /usr/local/bin/launchpad-copia >/dev/null <<'EOF'
#!/bin/bash
# Copia de Launchpad en un solo fichero cifrado. Pensada para cron: no pregunta nada.
set -euo pipefail

DESTINO=~/copias-launchpad
install -d -m 700 "$DESTINO"
T=$(mktemp -d -p "$DESTINO")
trap 'rm -rf "$T"' EXIT
D="$T/$(date +%F)"
mkdir -p "$D/bases-de-datos"

cd /opt/launchpad
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U launchpad -Fc launchpad > "$D/launchpad.dump"
cp .env "$D/env"
git describe --tags --always > "$D/version"
docker run --rm -v launchpad_lp-backups:/b:ro -v "$D/bases-de-datos":/o busybox:1.37 \
  sh -c "cp -r /b/. /o/ && chown -R $(id -u):$(id -g) /o"
tar czf - -C "$T" "$(date +%F)" \
  | gpg --batch --yes --pinentry-mode loopback --passphrase-file ~/.launchpad-copia-clave \
      --symmetric --cipher-algo AES256 -o "$T/copia.gpg"
# Solo si todo ha ido bien: así nunca queda una copia a medias con nombre de copia buena.
mv "$T/copia.gpg" "$DESTINO/launchpad-$(date +%F).tar.gz.gpg"

# Borra las de hace más de 14 días.
find "$DESTINO" -name 'launchpad-*.tar.gz.gpg' -mtime +14 -delete

# FALTA ESTO: envíala fuera del servidor (rsync, rclone, S3…). Por ejemplo:
# rsync -a "$DESTINO"/*.gpg usuario@otra-maquina:copias-launchpad/
EOF
sudo chmod 755 /usr/local/bin/launchpad-copia
launchpad-copia && ls -l ~/copias-launchpad
```

Deberías ver un `launchpad-….tar.gz.gpg` con la fecha de hoy. Prográmalo a una hora posterior a las 03:00 de Madrid; cron usa
la hora del servidor (`date` te la dice):

```bash
(crontab -l 2>/dev/null; echo '30 4 * * * /usr/local/bin/launchpad-copia >>$HOME/copias-launchpad/copia.log 2>&1') | crontab -
```

Nada te avisa si deja de funcionar: comprueba de vez en cuando que llega una copia nueva a su destino.

## Recuperar en un servidor nuevo

Necesitas la copia cifrada, su contraseña y un servidor que cumpla los [requisitos](install.md#1-requisitos). Si el
servidor antiguo sigue vivo, apágalo antes: con los dos en marcha, los datos se reparten entre ambos.

**1. DNS.** En Cloudflare, cambia los dos registros (`launchpad` y `*`) a la IP nueva. `nslookup launchpad.example.com 1.1.1.1`
debe responder con ella.

**2. Trae la copia y ábrela.** Desde tu ordenador, con la fecha de tu copia:

```bash
scp launchpad-2026-01-31.tar.gz.gpg usuario@10.0.0.10:
```

En el servidor:

```bash
install -d -m 700 ~/copias-launchpad
export GPG_TTY=$(tty)
gpg -d ~/launchpad-2026-01-31.tar.gz.gpg | tar xzf - -C ~/copias-launchpad
D=~/copias-launchpad/2026-01-31
ls "$D" "$D/bases-de-datos"
```

Deberías ver `launchpad.dump`, `env`, `version` y los `.dump` de tus apps. **Sigue en esta misma terminal**: los pasos que
vienen usan `$D`.

**3. Descarga la misma versión y constrúyela**, con el `.env` de la copia:

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
git checkout "$(cat "$D/version")"
alias lp='docker compose -f docker-compose.prod.yml'
install -m 600 "$D/env" .env
lp build
```

Si en el `.env` había un `LP_HTTPS_BIND` con una IP del servidor antiguo, cámbiala ahora.

**4. Recupera los datos de Launchpad.** El orden importa: primero la copia y después las migraciones.

```bash
lp up -d --wait postgres redis
lp exec -T postgres pg_restore -U launchpad -d launchpad < "$D/launchpad.dump"   # antes de migrar
lp run --rm api node db/dist/migrate.mjs                                         # crea también los volúmenes
```

Deberías ver `Migraciones aplicadas`. Comprueba que están tus proyectos:

```bash
lp exec -T postgres psql -U launchpad -d launchpad -Atc 'SELECT name FROM project'
```

**5. Devuelve las copias de las bases de datos**, antes de arrancar el resto:

```bash
docker run --rm -v launchpad_lp-backups:/b -v "$D/bases-de-datos":/o:ro busybox:1.37 cp -r /o/. /b/
```

**6. Arranca y pon el firewall:**

```bash
lp up -d --wait
```

Repite el paso [Firewall](install.md#6-firewall) de la instalación. El certificado se pide solo; puede tardar unos minutos
([cómo comprobarlo](install.md#5-comprobar-el-certificado-de-pruebas)).

**7. Recupera cada app.** Entra en `https://launchpad.example.com` con tu usuario de siempre. Están tus proyectos, sus
variables y su historial, pero las apps responden 502: sus imágenes no iban en la copia. En cada proyecto:

1. Si tiene base de datos, el panel avisa de que se volvió a crear **vacía**. En _Copias de seguridad_, elige la más
   reciente y pulsa **Restaurar**.
2. Pulsa **Desplegar** y espera a que termine.
3. Abre la app y comprueba que tiene sus datos.

**8. Cierra.** Borra la carpeta sin cifrar (`rm -r "$D"`) y vuelve a programar la copia externa.

**Qué no vuelve:** lo que se escribió después de la copia, y las versiones anteriores de cada app (podrás volver atrás solo
a las que despliegues a partir de ahora). Los webhooks de GitHub siguen valiendo: ni la dirección ni el secreto cambian.

### Mudarse sin perder nada

Si el servidor antiguo funciona, el camino es el mismo con un paso previo: en él, pulsa **Parar** en cada app, haz una copia
de su base de datos (**Copia ahora**) y, cuando acaben todas, la [copia externa](#copia-externa). Lo que se escriba después
no se traslada.

## Qué se ha probado

Con la 1.0.0, el recorrido entero en un Docker limpio, con las órdenes de esta guía: hacer la copia con el script, borrar el
servidor y recuperarlo desde el fichero cifrado, con sus proyectos y una base de datos gestionada
([detalle](install.md#qué-se-ha-verificado)). No se ha probado con datos de varios GB. Haz un ensayo en otra máquina antes de
necesitarlo.
