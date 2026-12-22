# Seguridad

Qué protege Launchpad, cómo lo hace, dónde está en el código y qué **no** protege. Si buscas cómo avisar de una
vulnerabilidad, está en [SECURITY.md](../SECURITY.md).

Launchpad no ha pasado ninguna revisión de seguridad externa. Lo que sigue sale del código y de sus tests.

- [Modelo de amenaza](#modelo-de-amenaza)
- [Qué puede hacer cada proceso](#qué-puede-hacer-cada-proceso)
- [Contenedores de las apps](#contenedores-de-las-apps)
- [Builds](#builds)
- [Redes y cortafuegos](#redes-y-cortafuegos)
- [Panel, sesión y API](#panel-sesión-y-api)
- [Webhooks de GitHub](#webhooks-de-github)
- [Secretos](#secretos)
- [Caddy y el certificado](#caddy-y-el-certificado)
- [Bases de datos gestionadas](#bases-de-datos-gestionadas)
- [Página «Servidor», rutas externas y alertas](#página-servidor-rutas-externas-y-alertas)
- [Vulnerabilidad conocida y aceptada](#vulnerabilidad-conocida-y-aceptada)
- [Qué no protege](#qué-no-protege)
- [Cómo comprobarlo](#cómo-comprobarlo)

## Modelo de amenaza

Hay un solo administrador, y solo se despliegan repositorios que él configura. Launchpad **no sirve para ejecutar
código de terceros**.

Se confía en el administrador, en su navegador, en el contenido de sus repositorios, en el servidor, en GitHub, en
Cloudflare y en las imágenes base que se descargan.

Se protege frente a:

| Atacante                                                             | Lo que no debe conseguir                                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Alguien en Internet que llega al puerto 443                          | Entrar en el panel, lanzar un deploy o averiguar qué proyectos existen                                       |
| Una app propia comprometida (una dependencia, un fallo)              | Controlar Docker o el servidor, cambiar las rutas, leer otras apps o los datos de Launchpad, robar la sesión |
| Alguien con una copia de la base de datos de Launchpad, sin la clave | Leer variables, tokens, secretos de webhook o contraseñas de las bases de datos                              |

## Qué puede hacer cada proceso

La API es lo que recibe peticiones de Internet, y no tiene el socket de Docker. Solo lo tiene el worker, que no
publica ningún puerto.

| Servicio            | Secretos que recibe                                        | Privilegios                                                                                   |
| ------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `caddy`             | Token de Cloudflare                                        | El único que publica un puerto (443). Sin root, sin capacidades, `no-new-privileges`          |
| `api`               | `MASTER_KEY`, contraseña de PostgreSQL                     | Sin root, sin capacidades, `no-new-privileges`, 768 MB de RAM                                 |
| `worker`            | `MASTER_KEY`, contraseña de PostgreSQL, webhook de Discord | **Socket de Docker, que equivale a ser root en el servidor.** Es root dentro de su contenedor |
| `web`               | Ninguno                                                    | Los ficheros del panel. Sin root, sin capacidades, `no-new-privileges`, 256 MB de RAM         |
| `postgres`, `redis` | `postgres`, su contraseña; `redis` no tiene                | Solo en `lp-data`, una red interna sin salida ni puertos publicados                           |

Está en `docker-compose.prod.yml`. `apps/worker/test/runtime-unit.test.ts` comprueba sobre el compose real que solo
Caddy publica un puerto, que cada secreto llega solo a quien lo usa y que solo el worker monta el socket. Ninguna
imagen de Launchpad lleva `npm`.

Ese reparto reduce el daño, pero tiene límites:

- Quien controle el **worker** controla el servidor entero, y puede leer los secretos de cualquier contenedor.
- Quien controle la **API** no tiene Docker, pero sí la `MASTER_KEY`, la base de datos y la cola: puede descifrar
  los secretos de los proyectos y desplegar lo que quiera.
- La API y el panel comparten la red `lp-control` con la Admin API de Caddy, que no tiene contraseña. Quien
  controle uno de esos dos contenedores puede cambiar rutas, y hay que dar por hecho que también puede llegar al
  token de Cloudflare.

`git` y `docker` se lanzan sin shell y con un entorno de lista blanca (`safeEnv` en
`apps/worker/src/run-command.ts`), que no incluye la `MASTER_KEY` ni la URL de la base de datos. Lo comprueba
`child-env.test.ts` con un proceso real.

## Contenedores de las apps

La especificación está en `apps/worker/src/container-spec.ts`. Antes de crear un contenedor, `assertSafeSpec()`
revisa el resultado final, y el deploy falla si encuentra algo prohibido.

| Medida                 | Qué hace                                                                                                        | Excepción o límite                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Sin root               | Rechaza la imagen si su `USER` es root y, tras arrancar, comprueba el uid real de los procesos con `docker top` | El contenedor del comando de release solo pasa la primera comprobación                   |
| Sin privilegios        | `CapDrop: ALL` y `no-new-privileges`                                                                            | Seccomp y AppArmor son los que trae Docker, sin perfil propio                            |
| Sin montajes           | Ni rutas del servidor, ni el socket de Docker, ni dispositivos                                                  | Un `VOLUME` de la imagen crea un volumen anónimo, que se borra con el contenedor         |
| Espacios propios       | No comparte red, procesos ni IPC con el servidor ni con otro contenedor                                         | El núcleo de Linux es el mismo para todos                                                |
| Sin puertos publicados | La única entrada es Caddy                                                                                       |                                                                                          |
| Límites                | 0,5 CPU, 512 MB sin swap, 256 procesos y logs de 10 MB × 3. Cada proyecto puede subir hasta 2 CPU y 2048 MB     | El disco no tiene tope: la app puede escribir en el sistema de ficheros de su contenedor |

Los topes por proyecto los aplica el worker, sin fiarse de lo que diga la base de datos.

**Tests.** `runtime-unit.test.ts` rompe cada regla y comprueba que se rechaza. `isolation.test.ts` ejecuta comandos
dentro de un contenedor real: el usuario no es 0, las capacidades efectivas son cero y no hay `docker.sock`.
`runtime.test.ts` despliega una imagen con otro nombre de usuario pero uid 0 y comprueba que se rechaza.

Antes de parar o borrar un contenedor, una red o un volumen, el worker comprueba su nombre exacto y sus etiquetas.
Si algo no cuadra, no lo toca: en el servidor puede haber contenedores que no son de Launchpad.

## Builds

**Un build no está aislado como una app.** Ejecuta el código del repositorio y sus dependencias en la red por
defecto de Docker (`docker0`):

- Puede llegar a los servicios del servidor que escuchen en todas las interfaces, y a los puertos que publiquen
  otros contenedores.
- No tiene límite de CPU ni de memoria. Solo lo corta el tiempo: 15 minutos por defecto (`BUILD_TIMEOUT_MINUTES`).
- Con las reglas del cortafuegos no llega a los metadatos de la nube (`169.254.169.254`, puerto 80), salvo lo que
  descargue el propio Docker con un `ADD http://…`, que no sale por esa red.

No llega a la Admin API de Caddy, a las otras apps ni a las bases de datos, porque están en otras redes. Tampoco
recibe los secretos: solo las variables marcadas como «de build», que son públicas.

Por eso un repositorio que no sea tuyo no debe construirse aquí.

## Redes y cortafuegos

Cada proyecto tiene su propia red, y cada base de datos gestionada, otra. El mapa completo está en
[architecture.md](architecture.md#redes).

| Desde una app hacia…                                    | ¿Llega?                                           |
| ------------------------------------------------------- | ------------------------------------------------- |
| Su propia base de datos gestionada                      | Sí                                                |
| Otra app o la base de datos de otro proyecto            | No                                                |
| PostgreSQL y Redis de Launchpad                         | No                                                |
| Admin API de Caddy                                      | No                                                |
| Servicios del propio servidor (SSH, una base de datos…) | No **si están puestas las reglas**; sin ellas, sí |
| Metadatos de la nube                                    | No **si están puestas las reglas**; sin ellas, sí |
| Puertos que publican otros contenedores del servidor    | **Sí**, salvo que actives la regla opcional       |
| Internet y la red local del servidor                    | **Sí**                                            |

Lo primero lo impone Docker. Lo que depende del servidor lo ponen las reglas de `infra/host/launchpad-iptables.sh`,
que se instalan a mano (están en la [guía de instalación](install.md)):

| Regla                                                              | Qué corta                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `INPUT -i lp-+ DROP`                                               | De las apps a los servicios del servidor                                                     |
| `INPUT -i ld-+ DROP`                                               | Lo mismo por la red de su base de datos                                                      |
| `DOCKER-USER -i lp-+ -d 169.254.0.0/16 DROP`                       | De las apps a los metadatos de la nube, que pueden dar credenciales del servidor             |
| `DOCKER-USER -i lp-+ -d 10.201.0.0/24 DROP`                        | De las apps a la red de control. Refuerza lo que ya hace Docker                              |
| `DOCKER-USER -i docker0 -d 169.254.169.254 -p tcp --dport 80 DROP` | De los builds a los metadatos de la nube                                                     |
| `DOCKER-USER -i lp-+ … --ctstate DNAT DROP` (opcional)             | De las apps a los puertos publicados por otros contenedores. Se activa con `LP_BLOCK_DNAT=1` |

La última es opcional porque también corta las llamadas de una app a otros servicios del servidor por su dominio
público. Actívala si en el servidor hay contenedores ajenos con puertos publicados, por ejemplo una base de datos.

**Límites de las reglas:**

- Nada avisa si faltan. Compruébalas con el script de abajo tras instalar, y después de cambiar la red o Docker.
- Se aplican después de que arranque Docker, así que al reiniciar el servidor hay unos segundos sin ellas.
- Solo son `iptables` y solo IPv4. Las redes que crea Launchpad no activan IPv6. No se han probado con `firewalld`
  ni con reglas propias de `nftables`.
- Si la IP pública está en una interfaz del propio servidor, la regla de la red de control debería cortar también
  las llamadas de una app a otra app, o al panel, por su dominio público. Es una deducción: no se ha probado en un
  servidor así.

**Script de comprobación.** `sudo sh infra/host/isolation-check.sh` crea dos contenedores y dos redes de prueba,
mira las reglas y prueba desde dentro. Al terminar borra lo que ha creado, y no cambia ninguna regla. Comprueba que
una app no llega al servidor (ni por su red ni por la de su base de datos), a los metadatos ni a la Admin API, que
sí tiene DNS, y que un contenedor en la red de los builds no llega a los metadatos. Si falta la regla opcional, lo
dice como `INFO`, no como fallo.

**Docker Desktop no aplica el aislamiento entre redes** (comprobado en Windows). Sirve para desarrollar, no para
comprobar el aislamiento: los tests que dependen de él se omiten ahí y se ejecutan en Linux, también en el CI.

## Panel, sesión y API

**Contraseña y sesión** (`apps/api/src/auth/`, `auth.test.ts`):

- La contraseña se guarda con argon2id (19 MiB, 2 iteraciones) y tiene 12 caracteres como mínimo. Un usuario que no
  existe cuesta lo mismo que una contraseña errónea y da el mismo mensaje.
- La sesión es un valor aleatorio de 32 bytes. En la base de datos solo está su hash.
- La cookie es `__Host-lp_session`, con `HttpOnly`, `Secure` y `SameSite=Strict`. Dura 7 días y no se renueva sola.
- Al cerrar la sesión, los logs que hubiera abiertos en directo se cortan en unos 15 segundos, siempre que
  PostgreSQL responda; si no, se vuelve a comprobar en la vuelta siguiente.
- No hay segundo factor. Si quieres más, limita el acceso al panel con una VPN.

**Las apps son vecinas del panel.** `app.example.com` y `launchpad.example.com` son el mismo sitio para el
navegador, así que `SameSite` no basta:

- **CSRF:** toda petición que modifica datos con cookie de sesión debe venir del origen exacto del panel (`Origin`
  o `Sec-Fetch-Site`). Una petición con otro `Origin` se rechaza siempre.
- **Cookies plantadas:** con el prefijo `__Host-`, el navegador no acepta esa cookie desde otro subdominio.
- **Nombres reservados:** ningún proyecto puede usar `launchpad` ni los demás subdominios reservados. Se añaden más
  con `RESERVED_SUBDOMAINS`.

**Cabeceras.** El panel se sirve con una política de contenido estricta (`apps/web/Caddyfile`): solo carga recursos
propios, no ejecuta scripts en línea y ninguna otra página puede incrustarlo. La excepción son los estilos en
línea, que están permitidos porque los diálogos los necesitan. Las respuestas de la API llevan las cabeceras por
defecto de helmet. **A tus apps no se les añade ninguna:** la política de contenido o HSTS los pone cada app.

**IP del cliente.** La API solo cree `X-Forwarded-For` si la conexión viene de Caddy (`TRUST_PROXY`, obligatorio en
producción; no admite `true`, `*` ni `/0`). Caddy escribe ahí la IP de quien conecta y borra las demás cabeceras de
ese tipo, así que un cliente no puede falsear la suya. Si pones otro proxy delante, todas las peticiones tendrán su
IP.

**Límites:**

| Qué                             | Límite                                                                     |
| ------------------------------- | -------------------------------------------------------------------------- |
| Intentos de login               | 5 por minuto e IP                                                          |
| Webhooks con firma válida       | 60 por minuto y proyecto                                                   |
| Webhooks con firma inválida     | 30 por minuto e IP                                                         |
| Webhooks a la vez               | 20, de 5 MB como mucho y con 10 segundos para llegar enteros               |
| Cuerpo de las demás peticiones  | 64 KB (256 KB al importar un `.env`)                                       |
| Copia que se sube para importar | 1024 MB (`IMPORT_MAX_MB`), escrita a disco según llega                     |
| Logs abiertos en directo        | 20 de deploys, 20 de apps, 20 de bases de datos y 10 de otros contenedores |

Los contadores por minuto están en memoria: se ponen a cero al reiniciar la API. El resto de la API no tiene límite
de peticiones.

**Validación.** Todos los endpoints validan con Zod (`packages/shared`), y las reglas más delicadas se repiten como
`CHECK` en PostgreSQL. Los ficheros de las copias se nombran con un uuid, nunca con texto del usuario.

**Errores.** Un fallo inesperado de la API responde «Error interno del servidor», sin detalles. Cuando falla
PostgreSQL, lo que el worker guarda y enseña en el panel dice la causa, sin la consulta ni sus parámetros. En los
logs de los contenedores de la API y del worker, en cambio, un error inesperado puede llevar la consulta completa
con sus parámetros; los secretos van ahí cifrados o como hash.

## Webhooks de GitHub

`apps/api/src/routes/webhooks.ts`. Tests: `webhooks.test.ts`, `webhook-unit.test.ts` y `webhook-bodies.test.ts`.

| Riesgo                            | Medida                                                                                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entrega falsificada               | HMAC-SHA256 sobre los bytes recibidos, con un secreto por proyecto y comparación en tiempo constante                                                                         |
| Averiguar qué proyectos existen   | Firma inválida, proyecto inexistente y proyecto sin webhook dan la misma respuesta y hacen el mismo trabajo                                                                  |
| Repetir una entrega capturada     | Cada entrega se procesa una vez, por su identificador. Ese identificador no va firmado, así que una copia con otro solo consigue volver a desplegar lo que ya hay en la rama |
| Desplegar código antiguo          | Se construye siempre el último commit de la rama, nunca el que dice el mensaje                                                                                               |
| Mensaje de otro repositorio       | El repositorio y la rama deben coincidir con los del proyecto                                                                                                                |
| Agotar el límite de otro          | Las firmas inválidas cuentan por IP, y nunca bloquean una entrega válida                                                                                                     |
| Llenar la memoria antes de firmar | 20 entregas a la vez y 10 segundos para recibir cada una. Con el cupo lleno se corta la más antigua que siga a medias                                                        |

La firma no se puede comprobar hasta tener el mensaje entero. Por eso el límite por IP se aplica **después** de
recibirlo y de calcular la firma: reduce el ruido, pero no ahorra ancho de banda ni CPU frente a una avalancha.
Launchpad no protege de un ataque de denegación de servicio.

## Secretos

**Cifrado.** Los secretos de los proyectos se guardan con AES-256-GCM (`packages/shared/src/crypto.ts`): variables,
tokens de GitHub, secretos de webhook y contraseñas de las bases de datos gestionadas. El cifrado incluye a qué
proyecto y a qué campo pertenece cada valor. Si alguien copia uno a otro proyecto dentro de la base de datos, o
convierte un secreto en variable de build, el descifrado falla y no se despliega.

**`MASTER_KEY`.** Son 32 bytes en base64. La tienen la API y el worker, porque el worker es quien pone las
variables en los contenedores. Guárdala fuera del servidor: si se pierde, los secretos cifrados no se recuperan. La
clave está en el `.env` del servidor, así que cifrar no protege de quien pueda leer ese fichero.

**Variables de entorno:**

- Las **de ejecución** solo llegan al contenedor de la app. La API no devuelve nunca su valor: para editar una hay
  que escribirla de nuevo. Quien tenga acceso a Docker en el servidor sí puede verlas con `docker inspect`.
- Las **de build** son públicas: quedan en la imagen y, en una web, en el código que descarga el navegador. El
  panel avisa si una parece un secreto.
- Si alguna no se puede descifrar, el deploy falla antes de clonar y la versión en marcha sigue.

**Token de repositorio privado.** Se recomienda uno _fine-grained_ de un solo repositorio, con
`Contents: Read-only`. Se pasa a git por variables de entorno y solo para `https://github.com/`: nunca en la URL,
en los argumentos ni en un fichero. `git-auth.test.ts` lo comprueba con git real, y también que no se reenvía al
seguir una redirección a otro servidor.

**En los logs se ocultan los valores, con excepciones.** El worker sustituye los secretos por `[oculto:NOMBRE]` en
los logs de los deploys, de las apps, de sus bases de datos y del comando de release, antes de guardarlos. Es una
red de seguridad, no una garantía:

- No se ocultan los valores de menos de 6 caracteres.
- No se detecta un valor transformado (en base64, partido en varias líneas…).
- Los logs de contenedores ajenos a Launchpad salen tal cual, y por eso hay que activarlos uno a uno.
- `docker logs` en el servidor muestra lo que la app escribe, sin ocultar nada.

Si las variables no se pueden descifrar, los logs de la app no se muestran.

### Rotar la `MASTER_KEY`

Los pasos están en [configuration.md](configuration.md#cambiar-la-master_key). Durante el cambio conviven dos
claves: la nueva (`MASTER_KEY`) cifra y descifra, y la anterior (`MASTER_KEY_PREVIOUS`) solo descifra.

`rotate-keys` vuelve a cifrar todos los secretos en una sola transacción, y se puede repetir. Si uno no se descifra
con ninguna de las dos claves, no cambia nada y dice cuál es, sin mostrar su valor. Un test (`env-vars.test.ts`)
recorre el esquema y falla si aparece una columna cifrada que el script no rota.

**Las copias que ya tengas siguen cifradas con la clave antigua.** Consérvala mientras las guardes.

**Si la clave se filtró junto con una copia de la base de datos, rotarla no basta:** esa copia se puede descifrar
con la clave antigua. Hay que cambiar los propios secretos en su origen.

## Caddy y el certificado

- La **Admin API** escucha solo en la IP de Caddy en la red de control (`10.201.0.2:2019`), y Caddy no arranca si
  se configura en todas las interfaces. No tiene contraseña: la protege la red, con la excepción de la API y el
  panel, que están en ella.
- El código del worker solo escribe rutas con sus propios identificadores y nunca reemplaza la configuración
  entera.
- Un dominio desconocido da 404. No hay certificados bajo demanda: se usa uno solo, `*.example.com`.
- El **token de Cloudflare** debe tener solo el permiso `Zone → DNS → Edit`, limitado a tu zona. Aun así, quien lo
  tenga puede cambiar todo el DNS del dominio. Solo lo recibe Caddy, y no se escribe en ningún fichero de su
  configuración.
- **Si el token caduca o se revoca, el certificado no se puede renovar.** Al vencer, el panel y todas las apps
  dejan de servir HTTPS válido, y Launchpad no avisa.

## Bases de datos gestionadas

`apps/worker/src/managed-db.ts`, `db-backup.ts` y `db-recovery.ts`.

- **Contenedor:** sin root, sin capacidades, con la raíz de solo lectura, sin puertos publicados y con límites. Las
  imágenes son dos y van fijadas por su resumen (_digest_).
- **Red:** interna y propia. Solo están la base de datos y la app de su proyecto; no hay salida a Internet. Los
  tests de `isolation.test.ts` comprueban que otra app no llega.
- **Usuario de la app:** no es superusuario, así que no puede ejecutar programas en el contenedor de PostgreSQL. La
  contraseña del superusuario es aleatoria y no se guarda: el worker administra por el socket local.
- **Contraseña de la app:** se genera al crear la base de datos, se guarda cifrada y el panel la enseña tapada.
  Está en las variables del contenedor de la app, con lo dicho arriba sobre `docker inspect`.
- **Importar una copia:** se carga con el usuario de la app y en una sola transacción. Solo se admite el formato de
  `pg_dump -Fc`; el SQL en texto se rechaza.
- **Copias de seguridad:** están **en el mismo disco y sin cifrar**. Contienen todos los datos de la app: trátalas
  como tales al descargarlas. Cada descarga queda registrada.

Cómo se hacen, se restauran y se sacan del servidor está en [backups.md](backups.md).

## Página «Servidor», rutas externas y alertas

- **Servidor.** Enseña todos los contenedores de la máquina, también los que no son de Launchpad, y es de solo
  lectura. El worker copia campo a campo lo permitido (`toServiceInfo` en `apps/worker/src/services.ts`): nunca
  salen las variables, los comandos, las rutas del servidor ni las IP de sus redes. Los logs de un contenedor ajeno
  se activan uno a uno, con un aviso, y la activación queda registrada.
- **Rutas externas.** Publican un servicio del servidor que no despliega Launchpad, por una red dedicada sin
  salida. El destino no puede ser una IP ni un componente de Launchpad, y el worker lo vuelve a comprobar al
  aplicar la ruta. Launchpad no añade autenticación: lo que publiques queda abierto a Internet.
- **Alertas.** Solo se admiten direcciones de webhook de Discord, para que el worker no haga peticiones a otros
  sitios. Los mensajes pasan por el mismo ocultador que los logs, con sus mismas excepciones, y no pueden mencionar
  a nadie.

## Vulnerabilidad conocida y aceptada

Un escaneo de la imagen del worker avisa de una vulnerabilidad alta:
[CVE-2026-92543](https://github.com/advisories/GHSA-7cfq-22r6-qp73), en `github.com/docker/docker` 28.5.2, una biblioteca
que `docker-buildx` 0.39.1 lleva dentro. Una respuesta DNS preparada puede hacer que Docker dé por «inseguro» un registro
de imágenes y descargue sin comprobar su certificado.

- **No tiene versión corregida** en esa biblioteca. El fallo se arregló en Docker Engine 29.8.2, que se publica con otro
  nombre de módulo.
- **El código con el fallo no está en la imagen.** De esa biblioteca, `docker-buildx` solo incluye un paquete que inventa
  nombres, `pkg/namesgenerator`. Es lo único que enseña esta orden:

  ```bash
  docker run --rm golang:1.27-alpine sh -c 'mkdir /m && cd /m && go mod init m && go get github.com/docker/buildx/cmd/buildx@v0.39.1 &&
    go list -deps github.com/docker/buildx/cmd/buildx' 2>/dev/null | grep '^github.com/docker/docker/'
  ```

- **Mitigación:** quien descarga imágenes es el Docker del servidor. Usa la versión 29.8.2 o posterior, no configures
  registros inseguros y no silencies el aviso.
- **Hay que revisarla en cada versión de Launchpad** y cada vez que cambie `BUILDX_VERSION` en `apps/worker/Dockerfile`: se
  repite la orden con la versión nueva. Si sale algún otro paquete, deja de estar aceptada hasta analizarlo. Si no sale
  ninguno, se quita este apartado.

Aceptada el 22 de diciembre de 2026 para la 1.0.0.

## Qué no protege

- **Un fallo de Docker o del núcleo.** Los contenedores no son máquinas virtuales. No se usa `userns-remap`: root
  dentro de un contenedor es root fuera. Las apps no son root; el worker sí, y las imágenes oficiales de PostgreSQL
  y Redis se usan tal cual.
- **Un repositorio malicioso.** Un build puede llegar a servicios del servidor, y una app tiene salida a Internet y
  a la red local.
- **Que te roben la sesión o la contraseña del administrador.** Con ellas se puede desplegar cualquier cosa. No hay
  segundo factor.
- **Probar contraseñas desde muchas direcciones.** El límite de acceso es por IP y la cuenta no se bloquea. Lo que lo
  hace inviable es una contraseña larga: el mínimo son 12 caracteres.
- **Paquetes vulnerables.** No se analizan las imágenes de las apps. Las imágenes base se fijan por etiqueta, no
  por resumen, salvo las de las bases de datos gestionadas. Las de Launchpad aplican los parches de Alpine al
  construirse, pero Docker puede reutilizar esa capa: para rehacerla siempre, construye con `--pull --no-cache`.
- **Perder el servidor.** No hay copias automáticas fuera de él.
- **Una avalancha de tráfico.** Los límites frenan abusos pequeños, no un ataque de denegación de servicio.
- **Tus apps.** Launchpad no les añade cabeceras, autenticación ni un filtro de peticiones.
- **Un servidor compartido con otras personas.** Quien esté en el grupo `docker` o pueda leer el `.env` lo controla
  todo.

## Cómo comprobarlo

```bash
pnpm test                                                                  # necesita Docker, PostgreSQL y Redis
pnpm --filter @launchpad/worker exec vitest run test/isolation.test.ts     # aislamiento, desde dentro de una app
pnpm test:instalacion                                                      # instalación completa de extremo a extremo
sudo sh infra/host/isolation-check.sh                                      # en el servidor: reglas y aislamiento
```

El CI pasa las tres primeras en Linux, en x64 y en ARM64. Los tests usan Docker, PostgreSQL, Redis y Caddy reales.
Cómo preparar el entorno está en [development.md](development.md).
