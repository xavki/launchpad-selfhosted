# Third-party notices

Launchpad is distributed under the MIT license (see [LICENSE](LICENSE)). This repository includes code or assets copied
from the following projects, which keep their own license and attribution:

## shadcn/ui (MIT)

The components in `apps/web/src/components/ui/` were generated with shadcn/ui and adapted.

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

`apps/web/public/favicon.svg` is Lucide's "rocket" icon. The dashboard icons are used through the `lucide-react` package
(npm dependency, same license).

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

## npm dependencies

They are not copied into the repository: `pnpm install` installs them according to `pnpm-lock.yaml`, each with its own
license. Reviewed on 2026-12-22 (`pnpm licenses list`): production ones are MIT, ISC, Apache-2.0, BSD-3-Clause, 0BSD and
Unlicense; development ones add BSD-2-Clause, BlueOak-1.0.0, MPL-2.0 and CC-BY-4.0 (`caniuse-lite` data). None is strong
copyleft.

## Container images

Docker downloads them on the server of whoever installs Launchpad; this repository does not redistribute them and
Launchpad's MIT license does not apply to them. Each image has its own:

| Image                                              | Use                               | Software license                                                                            |
| -------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------- |
| `caddy` + `caddy-dns/cloudflare` module            | Reverse proxy and certificates    | Apache-2.0                                                                                  |
| `postgres:17-alpine`, `postgres:17.12-alpine`      | Launchpad's and managed databases | PostgreSQL License                                                                          |
| `pgvector/pgvector`                                | Managed databases with vectors    | PostgreSQL License                                                                          |
| `redis:7-alpine` (7.4.x today)                     | Queue and streams                 | Since Redis 7.4: RSALv2 / SSPLv1 (allow your own use; restrict offering Redis as a service) |
| `node`, `busybox` (HTTP probe) and app base images | Builds and runtime                | Those of each image                                                                         |
