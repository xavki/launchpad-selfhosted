# Política de seguridad

## Versiones con soporte

| Versión            | Correcciones de seguridad |
| ------------------ | ------------------------- |
| 1.0.x              | Sí                        |
| Anteriores a 1.0.0 | No                        |

Launchpad está en mantenimiento y lo lleva una sola persona. Los avisos se atienden, pero sin un plazo garantizado.

## Cómo avisar

**No abras una incidencia pública.** Usa el
[aviso privado de GitHub](https://github.com/xavki/launchpad-selfhosted/security/advisories/new): solo lo ven quien
lo envía y quien mantiene el proyecto.

Ayuda que incluyas:

- la versión o el commit;
- qué se consigue y desde dónde: Internet, una app desplegada o el panel;
- los pasos para reproducirlo;
- los logs que hagan falta, **sin secretos**.

Cuando haya una corrección, se publicará una versión nueva y el aviso. Si quieres, con tu nombre.

## Qué entra

- Entrar en el panel, o hacer algo desde fuera, sin ser el administrador.
- Lanzar un deploy con un webhook sin la firma correcta.
- Que una app desplegada llegue a Docker, a otra app, a los datos de Launchpad o a la configuración de Caddy; o al
  servidor, con las reglas del cortafuegos puestas.
- Que un secreto salga por la API, el panel o los logs, fuera de las excepciones documentadas.

## Qué no entra

- Los límites que [docs/security.md](docs/security.md) ya describe. Por ejemplo: un build puede llegar a servicios
  del servidor, los valores cortos no se ocultan en los logs y no hay segundo factor.
- Lo que exige ser ya el administrador, o tener acceso al servidor o a Docker.
- La denegación de servicio por volumen de tráfico.
- Los fallos de Docker, Caddy, PostgreSQL o Redis: avisa a cada proyecto. Sí entran si la causa es cómo los usa
  Launchpad.
- Los fallos de las apps que tú despliegas.
