# Contribuir

Launchpad es un proyecto personal, está terminado y en mantenimiento. Se agradece la ayuda, pero no va a crecer en
funciones.

## Qué encaja

- **Errores**, con los pasos para reproducirlos. Mejor aún si traes un test que falle.
- **Problemas de seguridad**, siempre en privado: [SECURITY.md](SECURITY.md).
- **Documentación** que esté mal, falte o no se entienda.
- **Actualizaciones** de dependencias que corrijan un fallo o una vulnerabilidad.

## Qué no encaja

Funciones nuevas, otros proveedores de Git o de DNS, varios usuarios o varios servidores. No es que sean malas
ideas: es que Launchpad está hecho para una persona y un servidor. Si las necesitas, haz un _fork_ (la licencia es
MIT) o mira [las alternativas](README.md#por-qué-no-coolify-dokploy-o-caprover).

Antes de preparar un cambio grande, abre una incidencia y lo hablamos. Así no trabajas en balde.

## Antes de enviar un cambio

El entorno se prepara como explica [docs/development.md](docs/development.md): Node 24, pnpm y Docker. Después:

```bash
pnpm lint          # también el formato: `pnpm format` lo arregla
pnpm typecheck
pnpm test          # usa PostgreSQL, Redis, Docker y Caddy de verdad
pnpm build
pnpm --filter @launchpad/web test:e2e    # si tocas el panel: sus pruebas en un navegador
```

El CI pasa todo esto y, además, instala la plataforma entera (`pnpm test:instalacion`). Esa prueba necesita el
puerto 80 libre, se niega a empezar si ya hay un `.env` o un Launchpad en la máquina, y al terminar borra lo que ha
creado.

- **Un error corregido lleva un test** que falle sin la corrección.
- **Si cambia lo que ve quien lo usa o lo instala**, actualiza su documento y el [CHANGELOG.md](CHANGELOG.md).
- **Ni secretos ni datos reales** en el código, los tests o las capturas. Usa `example.com` y valores inventados.

## Commits

Pequeños, en español y con [Conventional Commits](https://www.conventionalcommits.org/es/v1.0.0/):

```text
fix(worker): los errores de la base de datos dicen su causa, no la consulta ni sus parámetros
docs: explicar cómo rotar la clave maestra
```

Tipos: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`. El ámbito (`api`, `worker`, `web`, `shared`, `db`)
es opcional. Al enviar un cambio aceptas que se publique con la [licencia MIT](LICENSE) del proyecto.
