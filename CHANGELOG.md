# Cambios

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y las versiones,
[SemVer](https://semver.org/lang/es/).

## [1.0.0] - 2026-12-22

Primera versión con número. Si ya tenías Launchpad instalado, lee antes [Al actualizar](#al-actualizar).

### Añadido

- `.env.production.example`: para instalar basta con 6 valores. El resto se deduce del dominio.
- Las bases de datos gestionadas avisan si se ha perdido su volumen. El panel dice la fecha y ofrece restaurar una
  copia. Antes se recreaban vacías y el aviso decía que no se había perdido nada.
- La copia diaria se hace igualmente si el worker estaba parado a su hora.
- La `MASTER_KEY` se puede rotar con la imagen de producción ([cómo](docs/configuration.md#cambiar-la-master_key)).
- El panel muestra la versión al pie.
- Comprobaciones de salud en Caddy, la API y el panel: `up -d --wait` espera a que respondan. El worker no tiene.
- Guías de [configuración](docs/configuration.md), [uso](docs/usage.md), [actualización](docs/update.md),
  [copias](docs/backups.md), [problemas frecuentes](docs/troubleshooting.md) y [desarrollo](docs/development.md).
- Una prueba que instala la plataforma entera y la usa (`pnpm test:instalacion`), que también pasa el CI, y pruebas
  del panel en un navegador.

### Cambiado

- **Importar una base de datos solo admite el formato de `pg_dump -Fc`.** El SQL en texto (`.sql`) se rechaza.
- Restaurar o importar una base de datos y desplegar su proyecto ya no pueden coincidir. Lo segundo que se pida se
  rechaza con un mensaje claro, y un push que llegue entretanto espera.
- Al parar, el worker espera hasta 2 minutos al trabajo en curso, salvo que PostgreSQL o Redis ya se hayan parado.
- Los logs de los contenedores de la plataforma rotan (3 ficheros de 10 MB). La API tiene un tope de 768 MB de
  memoria, y el panel, de 256 MB.
- El script que comprueba el aislamiento es ahora `infra/host/isolation-check.sh`. Si falta la regla opcional, lo
  dice como aviso y no como fallo.
- Se retira `docker-compose.prod.fallback-8443.yml`. Para usar otro puerto está `LP_HTTPS_PORT`.

### Corregido

- **Restaurar o importar no deja la base de datos a medias.** Antes se guarda una copia, y si algo falla o el
  worker muere, se vuelve a cargar. Si ni eso es posible, el panel lo dice y no se retira ninguna copia hasta que
  restaures una. Una operación interrumpida ya no la deja bloqueada.
- Un corte breve de PostgreSQL, Docker o Caddy durante un deploy ya no lo pierde ni bloquea el proyecto.
- Si Caddy se reinicia durante un build, las rutas vuelven en unos segundos. Antes esperaban a que acabase.
- Un deploy que se corta mientras arranca la versión nueva avisa como cualquier otro deploy fallido.
- Descargar e importar copias funciona con las imágenes de producción.
- Caddy y el panel arrancan aunque el repositorio se haya clonado con permisos restringidos (`umask 077`).
- Quedarse sin disco durante una copia da un error claro y una alerta, y no tumba el worker.
- Una operación que se dio por fallida porque la cola no respondía ya no puede ejecutarse sola más tarde.
- Un push que no se pudo encolar se puede reenviar desde GitHub. Antes se descartaba por repetido.
- Borrar un proyecto con la cola caída, o con PostgreSQL, Docker o Caddy sin responder un momento, ya no deja su app
  publicada ni se salta su copia final.
- Panel: una sesión caducada o un corte de red no borran lo escrito, los errores salen junto a su botón, los logs
  dicen por qué se cortan y las acciones que cortan el servicio piden confirmación.
- Panel: se puede usar con el teclado y en pantallas pequeñas, y el contraste es suficiente en claro y en oscuro.

### Seguridad

- El token de Cloudflare solo lo recibe Caddy, y el webhook de Discord, solo el worker.
- El panel lleva una política de contenido que no permite scripts en línea ni incrustarlo en otra página.
- Al cerrar la sesión se cortan los logs que hubiera abiertos en directo.
- Los webhooks tienen un tope de entregas a la vez y un plazo para recibirlas, también antes de comprobar la firma.
- El cortafuegos impide que un build llegue a los metadatos de la nube. **Sigue pudiendo llegar a otros servicios
  del servidor.**
- La API y el panel ya no tienen ninguna capacidad de Linux, y el contenedor del panel deja de ser root. **El
  worker sigue siendo root**, y su acceso a Docker equivale a serlo en el servidor.
- Las imágenes se construyen con los parches de Alpine. Las de la API y el worker ya no llevan `npm`. Caddy y el
  `docker buildx` del worker se compilan con bibliotecas corregidas que sus versiones publicadas aún no traen.
- Un sitio estático sin `Dockerfile` cuyo repositorio trae un `.dockerignore` ya no publica la carpeta `.git`.
- Lo que imprime la comprobación de salud de una app pasa por el ocultador de secretos, con sus excepciones de
  siempre.
- Los errores de PostgreSQL que el worker guarda o enseña en el panel dicen la causa, sin la consulta ni sus
  parámetros.
- Queda un aviso alto en una biblioteca de terceros, CVE-2026-92543. No tiene corrección y su código no está en la imagen:
  [por qué se acepta](docs/security.md#vulnerabilidad-conocida-y-aceptada).

### Al actualizar

Los pasos están en [docs/update.md](docs/update.md). Lo que cambia:

- **Los ficheros `.sql` ya no se pueden importar.** Al cargar uno, `psql` obedece también órdenes que lanzan
  programas, y además se podían corromper los acentos. Cómo convertirlo está en la
  [guía de uso](docs/usage.md#importar-una-base-de-datos).
- **El script del cortafuegos tiene una regla nueva.** Si lo tienes instalado, cópialo otra vez y vuelve a
  ejecutarlo.
- **Si tienes un sitio estático sin `Dockerfile` y con `.dockerignore`, despliégalo otra vez.** Hasta entonces, la
  versión en marcha puede seguir publicando la carpeta `.git` de su repositorio.
- Tu `.env` sigue valiendo: lo que esté escrito en él manda sobre lo que se deduce del dominio.
- La migración solo añade dos columnas, que las versiones anteriores ignoran. Para volver atrás no hace falta
  restaurar la base de datos.

[1.0.0]: https://github.com/xavki/launchpad-selfhosted/releases/tag/v1.0.0
