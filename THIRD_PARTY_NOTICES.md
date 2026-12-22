# Avisos de terceros

Launchpad se distribuye con licencia MIT (ver [LICENSE](LICENSE)). Este repositorio incluye código o recursos
copiados de los proyectos siguientes, que conservan su propia licencia y atribución:

## shadcn/ui (MIT)

Los componentes de `apps/web/src/components/ui/` se generaron con shadcn/ui y se adaptaron.

```text
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Lucide (ISC)

`apps/web/public/favicon.svg` es el icono «rocket» de Lucide. Los iconos del panel se usan a través del paquete
`lucide-react` (dependencia npm, misma licencia).

```text
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other
copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is
hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE
INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE,
DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN
CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## Dependencias npm

No se copian en el repositorio: las instala `pnpm install` según `pnpm-lock.yaml`, cada una con su licencia.
Revisión del 2026-12-22 (`pnpm licenses list`): las de producción son MIT, ISC, Apache-2.0, BSD-3-Clause, 0BSD y
Unlicense; las de desarrollo añaden BSD-2-Clause, BlueOak-1.0.0, MPL-2.0 y CC-BY-4.0 (datos de `caniuse-lite`).
Ninguna es copyleft fuerte.

## Imágenes de contenedor

Las descarga Docker en el servidor de quien instala Launchpad; este repositorio no las redistribuye y la licencia MIT
de Launchpad no se aplica a ellas. Cada imagen tiene la suya:

| Imagen                                             | Uso                              | Licencia del software                                                                                        |
| -------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `caddy` + módulo `caddy-dns/cloudflare`            | Proxy inverso y certificados     | Apache-2.0                                                                                                   |
| `postgres:17-alpine`, `postgres:17.12-alpine`      | BD de Launchpad y BD gestionadas | PostgreSQL License                                                                                           |
| `pgvector/pgvector`                                | BD gestionadas con vectores      | PostgreSQL License                                                                                           |
| `redis:7-alpine` (hoy 7.4.x)                       | Cola y streams                   | Desde Redis 7.4: RSALv2 / SSPLv1 (permiten el uso propio; restringen ofrecer Redis como servicio a terceros) |
| `node`, `busybox` (sonda HTTP) y bases de las apps | Builds y ejecución               | Las de cada imagen                                                                                           |
