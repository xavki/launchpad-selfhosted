# Development

How to run Launchpad on your computer to change it. To use it, go to [Installing](install.md). The rules for sending a
change are in [CONTRIBUTING.md](../CONTRIBUTING.md), and how it is built inside, in [Architecture](architecture.md).

## Local environment

You need Node 24, pnpm 10 (`corepack enable`), Git and Docker with Compose and Buildx. Docker Desktop works. There cannot
be an installed Launchpad on the same machine: they use the same container and network names.

```bash
git clone https://github.com/xavki/launchpad-selfhosted.git
cd launchpad-selfhosted
pnpm install
cp .env.example .env
pnpm db:up          # Postgres, Redis and Caddy, on 127.0.0.1 only; the first time it builds Caddy and takes a while
pnpm db:migrate
pnpm --filter @launchpad/api admin:create
pnpm dev            # API on :4000, dashboard on :5173 and worker, reloading on save
```

Open `http://localhost:5173` and sign in. Create a project and deploy it: the app is at `http://<subdomain>.localhost:8080`,
with Chrome, Edge or Firefox.

To save variables, tokens or webhooks, and to create databases, put a `MASTER_KEY` in `.env`
(`openssl rand -base64 32`) and restart `pnpm dev`.

| Command          | What it does                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`      | ESLint and format check. `pnpm format` fixes it.                                                                                |
| `pnpm typecheck` | TypeScript, in every package.                                                                                                   |
| `pnpm build`     | Compiles everything.                                                                                                            |
| `pnpm db:down`   | Stops Postgres, Redis and Caddy without deleting their data. `docker compose -f docker-compose.dev.yml down -v` deletes it too. |

### Language

Every user-facing text is written in both languages with `tr('español', 'English')`, from
`packages/shared/src/i18n.ts`. The server uses `LAUNCHPAD_LANG`; tests set it to `es`, because they check the Spanish
texts.

### The dashboard through Caddy

As in production, with the dashboard and apps behind the same Caddy. In `.env`, change this line, restart `pnpm dev` and
open `http://launchpad.localhost:8080`:

```dotenv
WEB_ORIGIN=http://launchpad.localhost:8080
```

### A webhook without GitHub

GitHub cannot reach your computer. This script signs and sends a delivery like theirs. The secret and the id are in the
project, under _GitHub webhook_ (the id is the end of the _Payload URL_):

```bash
LP_WEBHOOK_SECRET=<secret> pnpm --filter @launchpad/api webhook:send -- \
  --url http://127.0.0.1:4000/api/webhooks/github/<id> --repo user/repo --ref refs/heads/main
```

With `--event ping` it sends a ping. With `--delivery <guid>` it repeats a delivery.

### Known Docker Desktop problem

If the Caddy container restarts, port 8080 may stop answering even though Caddy works. Recreating it fixes it. The worker,
if running, gives it its routes back within half a minute:

```bash
docker compose -f docker-compose.dev.yml up -d --force-recreate caddy caddy-admin
```

## Repository structure

```text
apps/api          API (Fastify): session, projects, webhooks. Validates, stores and queues jobs
apps/worker       Worker: builds, starts, switches routes, backups and alerts. The only one that talks to Docker and Caddy
apps/web          Dashboard (React and Vite)
packages/shared   Rules, types and validation (Zod) common to all three; encryption
packages/db       Schema (Drizzle), migrations and PostgreSQL client
infra/caddy       Caddy image and its configuration templates
infra/host        Firewall and isolation check of a server
infra/dev         Helpers for the local environment
e2e               Test of a complete installation
```

- The templates `infra/caddy/templates/*.json` are generated: change `infra/caddy/generate-templates.mjs` and run
  `node infra/caddy/generate-templates.mjs`.
- If you add an environment variable, it goes in the API's or worker's `env.ts`, in
  [`.env.example`](../.env.example) and in [Configuration](configuration.md).

## Tests

> **Worker tests use your machine's real Docker:** they build images and create and delete containers, networks and
> volumes. They only touch their own, but don't run them on a server with Launchpad. Stop `pnpm dev` first: its automatic
> cleanup would delete the tests' images.
>
> API and worker tests **empty** the `launchpad_test` database and Redis database 1 on every test.

| What it tests           | Command                                 | What it needs                                                     |
| ----------------------- | --------------------------------------- | ----------------------------------------------------------------- |
| All but the last two    | `pnpm test`                             | `pnpm db:up` and Docker. The first time it downloads base images. |
| Rules and encryption    | `pnpm --filter @launchpad/shared test`  | Nothing.                                                          |
| API                     | `pnpm --filter @launchpad/api test`     | Postgres and Redis.                                               |
| Worker                  | `pnpm --filter @launchpad/worker test`  | Postgres, Redis and Docker. The slowest: they really deploy.      |
| Dashboard, in a browser | `pnpm --filter @launchpad/web test:e2e` | Google Chrome. The API is mocked.                                 |
| A whole installation    | `pnpm test:instalacion`                 | A test machine with Docker, Internet and port 80 free.            |

A single file: `pnpm --filter @launchpad/worker exec vitest run test/crash.test.ts`.

The test addresses (`DATABASE_URL_TEST` and `REDIS_URL_TEST`) come from the root `.env`. The test database structure is
updated on its own.

**`pnpm test:instalacion`** follows the steps of [install.md](install.md) with the production compose file: installs,
deploys two apps, creates a database, backs it up and restores it, sends a signed push, rolls back, kills the worker in
the middle of a deploy and removes everything. It refuses to start if there is a `.env` or a Launchpad on the machine, so
run it in a separate clone. With `--conservar` it leaves the installation running.

CI runs all of this on every pull request and every push to `main`, on x86_64 and ARM64 (the dashboard ones, only on
x86_64).

### Tests that don't run on their own

**Isolation between networks.** Docker Desktop does not apply it, and those tests are skipped. To run them on Windows or
macOS, use a Linux Docker inside a container:

```bash
docker run -d --privileged --name lp-dind -e DOCKER_TLS_CERTDIR= \
  -p 127.0.0.1:23750:2375 -p 127.0.0.1:22019:12019 -p 127.0.0.1:28080:18080 docker:dind
export DOCKER_HOST=tcp://127.0.0.1:23750
until docker info >/dev/null 2>&1; do sleep 1; done
docker pull busybox:1.37
grep -ohE "(postgres|pgvector/pgvector):[^']+@sha256:[a-f0-9]{64}" packages/shared/src/managed-db.ts \
  | sort -u | xargs -n1 docker pull
TEST_PUBLISH_HOST=0.0.0.0 TEST_CADDY_ADMIN_URL=http://127.0.0.1:22019 TEST_CADDY_HTTP_URL=http://127.0.0.1:28080 \
  pnpm --filter @launchpad/worker exec vitest run test/isolation.test.ts
unset DOCKER_HOST
docker rm -f -v lp-dind
```

That Docker listens without a password: only on `127.0.0.1` and only while the test lasts. `infra/dev/same-vm-db-check.sh`
is run the same way; it shows which of the server's own databases an app can reach, with and without the firewall rules;
the commands are at the top of the file.

**A real private repository.** With a read-only token in `.env` (`LP_TEST_GITHUB_TOKEN`) and the repo in
`LP_TEST_PRIVATE_REPO=user/repo`:

```bash
pnpm --filter @launchpad/worker exec vitest run test/private-repo.test.ts
```

**An external database**, over the Internet:

```bash
LP_TEST_EXTERNAL_DATABASE_URL='postgres://user:password@host:5432/db' \
  pnpm --filter @launchpad/worker exec vitest run test/external-db.test.ts
```

### A test certificate from your computer

To try HTTPS changes without a server. You need a domain on Cloudflare and its
[token](install.md#2-dns-and-cloudflare-token); it does not change your records: Caddy creates a temporary one and deletes
it.

1. In `.env`:

   ```dotenv
   LP_TLS_MODE=staging
   LP_BASE_DOMAIN=example.com
   LP_ACME_EMAIL=your-email@example.com
   CLOUDFLARE_API_TOKEN=<the token>
   ```

2. Recreate Caddy and wait for `certificate obtained successfully`:

   ```bash
   docker compose -f docker-compose.dev.yml up -d --build --force-recreate caddy caddy-admin
   docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
   ```

3. Check it. You should see `*.example.com` and an issuer with `(STAGING)`:

   ```bash
   echo | openssl s_client -connect 127.0.0.1:8443 -servername test.example.com 2>/dev/null \
     | openssl x509 -noout -subject -issuer
   ```

To go back, remove those lines and recreate Caddy again. When repeating the test, Let's Encrypt may reuse the previous
authorization and issue without creating the record.

## Adding a migration

1. Change `packages/db/src/schema.ts`.
2. Generate the SQL, with a name that says what it does:

   ```bash
   pnpm db:generate --name disk_limit
   ```

   It creates `packages/db/drizzle/NNNN_disk_limit.sql` and updates the `meta` folder. Commit both.

3. **Read the SQL.** Drizzle does not know whether a new required column needs a value for existing rows.
4. Apply it with `pnpm db:migrate`. You should see `Migrations applied` (or the Spanish text, depending on your language).
5. Run the tests: they also apply it to their database.

Rules:

- **Don't change a published migration.** Make another: installations that already have it won't run it again.
- **The previous version has to work with the new schema.** Being able to
  [go back](update.md#5-go-back-to-the-previous-version) without restoring the database depends on it. Add first; delete
  or rename in a later version. If there is no choice, say so in the [CHANGELOG](../CHANGELOG.md).
- **A new secret** is stored encrypted, in a column ending in `_enc`, and added to the list in
  `apps/api/src/key-rotation.ts`. A test fails if you forget.
