# Configuration

Everything is configured in one file, `/opt/launchpad/.env`. **In a normal installation six values are enough**
([required](#required)); the rest have a reasonable default.

To change something, edit `.env` and apply it:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
nano .env
lp up -d        # recreates only the affected containers
lp ps
```

You should see them all running. If one keeps restarting, see [If something does not start](#if-something-does-not-start).
Recreating the worker waits up to 2 minutes for what it is doing to finish; do it with no deploys in progress.

> Don't display `.env` on screen. `docker compose config` and `docker inspect` also show its values.

## Required

| Variable               | What it is                                                                                                          | Who receives it                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `LP_BASE_DOMAIN`       | Your domain. The dashboard lives at `launchpad.<domain>` and each app at `<subdomain>.<domain>`.                    | Caddy; API and worker, derived |
| `LP_TLS_MODE`          | `staging`: test certificate. `production`: the real one, and the default if missing. `local`: HTTP, no certificate. | Caddy                          |
| `LP_ACME_EMAIL`        | Email of the Let's Encrypt account. Not needed in `local` mode.                                                     | Caddy                          |
| `CLOUDFLARE_API_TOKEN` | Token with a single permission, editing your zone's DNS. Not needed in `local` mode.                                | Caddy only                     |
| `POSTGRES_PASSWORD`    | Password of Launchpad's database. Letters and numbers only, because it goes inside a URL.                           | Postgres, API and worker       |
| `MASTER_KEY`           | Key that encrypts stored secrets: 32 bytes in base64 (`openssl rand -base64 32`).                                   | API and worker                 |

- **`LP_BASE_DOMAIN`**. Changing it moves the dashboard and every app. The new domain needs its DNS records and a token
  that covers it, and you will have to fix the _Payload URL_ of each webhook on GitHub.
- **`POSTGRES_PASSWORD`** is only used the first time, when the database is created. Changing it later in `.env` leaves
  Launchpad without access. To really change it: `lp exec postgres psql -U launchpad -d launchpad`, type `\password`
  inside and set the new one; then the same in `.env` and `lp up -d`.
- **`MASTER_KEY`**. Without it Launchpad starts, but you cannot save variables, tokens or webhooks, or create
  databases. Don't change it by hand: use [Changing the MASTER_KEY](#changing-the-master_key).

## Derived automatically

`docker-compose.prod.yml` computes them from the ones above. You don't need to write them; if they are in `.env`, they win.

| Variable          | Derived value                                             | Used by        | When to write it                       |
| ----------------- | --------------------------------------------------------- | -------------- | -------------------------------------- |
| `WEB_ORIGIN`      | `https://launchpad.<domain>`                              | API            | With a port other than 443, or locally |
| `PUBLIC_BASE_URL` | `https://<domain>` (app links come from it)               | API            | With a port other than 443, or locally |
| `PANEL_URL`       | `https://launchpad.<domain>` (link in alerts)             | Worker         | With a port other than 443, or locally |
| `BASE_DOMAIN`     | `LP_BASE_DOMAIN`                                          | Worker         | Not needed                             |
| `DATABASE_URL`    | `postgres://launchpad:<password>@postgres:5432/launchpad` | API and worker | Not needed                             |
| `REDIS_URL`       | `redis://redis:6379`                                      | API and worker | Not needed                             |
| `CADDY_ADMIN_URL` | `http://10.201.0.2:2019`                                  | Worker         | Not needed                             |
| `CADDY_CONTAINER` | `launchpad-caddy`                                         | Worker         | Not needed                             |

`WEB_ORIGIN` must be **exactly** the address you open the dashboard with. If it does not match, signing in fails with
"Origin not allowed".

Watch your shell: if you have **exported** a variable with the same name as one of these, Compose uses that one and not
the one in `.env`.

## Optional

### Language (API and worker)

| Variable         | Default | What it does and when to touch it                                                                                                                                                  |
| ---------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LAUNCHPAD_LANG` | `en`    | `en` or `es`. Language of server messages: deploy logs, alerts and scripts. The dashboard has its own switch (it starts with your browser's language) and the API answers in that. |

### Port and address (Caddy)

| Variable        | Default   | What it does and when to touch it                                                                                        |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `LP_HTTPS_PORT` | `443`     | HTTPS port. Change it if another program uses 443. In `local` mode it must be `80`.                                      |
| `LP_HTTPS_BIND` | `0.0.0.0` | Server IP it listens on. Set a specific one if another program already uses the port on another IP (for example, a VPN). |

With another port you also have to write the three addresses, and pass `LP_PORT=8443` to the
[firewall script](install.md#6-firewall):

```dotenv
LP_HTTPS_PORT=8443
WEB_ORIGIN=https://launchpad.example.com:8443
PUBLIC_BASE_URL=https://example.com:8443
PANEL_URL=https://launchpad.example.com:8443
```

### API and worker

| Variable              | Default | What it does and when to touch it                                                                                                                                                           |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RESERVED_SUBDOMAINS` | empty   | Subdomains no project can ask for, comma-separated (`blog,mail2`). Add those of other services on your domain. `www`, `api`, `admin`, `launchpad`, `mail` and `caddy` are already reserved. |
| `MASTER_KEY_PREVIOUS` | empty   | Only while [changing the `MASTER_KEY`](#changing-the-master_key).                                                                                                                           |

### API

| Variable                           | Default | Limits   | What it does and when to touch it                                                                            |
| ---------------------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `SESSION_TTL_HOURS`                | `168`   | 1–720    | Hours your session lasts (7 days).                                                                           |
| `LOGIN_RATE_LIMIT_MAX`             | `5`     | from 1   | Sign-in attempts per minute from the same IP.                                                                |
| `WEBHOOK_PROJECT_LIMIT_PER_MIN`    | `60`    | 1–10000  | GitHub deliveries per minute and project. Raise it only if a project receives more.                          |
| `WEBHOOK_INVALID_IP_LIMIT_PER_MIN` | `30`    | 1–10000  | Requests with a fake signature per minute and IP before answering 429.                                       |
| `IMPORT_MAX_MB`                    | `1024`  | 1–100000 | Maximum size, in MB, of a dump you upload to import. Raise it for a large database; you need plenty of disk. |

### Worker: deploys

| Variable                     | Default        | Limits | What it does and when to touch it                                                                                    |
| ---------------------------- | -------------- | ------ | -------------------------------------------------------------------------------------------------------------------- |
| `BUILD_TIMEOUT_MINUTES`      | `15`           | 1–120  | Time limit to clone and build. Raise it if your builds take longer.                                                  |
| `HEALTH_TIMEOUT_SECONDS`     | `60`           | 5–600  | Time limit for a new version to respond. Raise it if an app is slow to start.                                        |
| `LIVENESS_SECONDS`           | `10`           | 1–300  | Only if the `PROBE_IMAGE` image cannot be downloaded: seconds the app has to stay alive to be considered good.       |
| `DRAIN_SECONDS`              | `5`            | 0–300  | Seconds the old version stays alive after the switch, to finish requests in progress.                                |
| `PROBE_IMAGE`                | `busybox:1.37` | —      | Image used to check over HTTP an app without its own health check. Change it if you use a copy in your own registry. |
| `RECONCILE_INTERVAL_SECONDS` | `30`           | 5–3600 | How often the database, Docker and Caddy are compared and differences fixed.                                         |

### Worker: app limits

They apply on the next deploy. Each project can have its own ([how](usage.md#cpu-and-memory-limits)).

| Variable            | Default | What it does and when to touch it                                                            |
| ------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `APP_CPUS`          | `0.5`   | CPU of an app that does not set its own.                                                     |
| `APP_MEMORY_MB`     | `512`   | RAM of an app that does not set its own. If exceeded, Docker kills and restarts it.          |
| `APP_PIDS_LIMIT`    | `256`   | Processes and threads per app.                                                               |
| `APP_MAX_CPUS`      | `2`     | Maximum a project can ask for. The dashboard allows no more than 4, even if you set more.    |
| `APP_MAX_MEMORY_MB` | `2048`  | Maximum a project can ask for. The dashboard allows no more than 8192, even if you set more. |

### Worker: managed databases

CPU and RAM are set when each database is created: changing them here does not affect existing ones.

| Variable        | Default | What it does and when to touch it                                                 |
| --------------- | ------- | --------------------------------------------------------------------------------- |
| `DB_CPUS`       | `0.5`   | CPU of each new database.                                                         |
| `DB_MEMORY_MB`  | `512`   | RAM of each new database (minimum 128). Raise it if you are going to store a lot. |
| `DB_PIDS_LIMIT` | `256`   | Processes per database (minimum 32).                                              |

The time of the daily backup (03:00 Madrid time) cannot be changed.

### Worker: cleanup

| Variable                    | Default | Limits | What it does and when to touch it                                                                                                                                  |
| --------------------------- | ------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `IMAGES_KEEP_PER_PROJECT`   | `3`     | 1–50   | Previous versions of each app that are kept, besides the running one. They are the ones you can go back to. Lower it if you are short of disk.                     |
| `BUILD_CACHE_MAX_AGE_HOURS` | `0`     | 0–8760 | Deletes build cache older than this many hours (`168`, one week). `0` leaves it alone. It is shared by the whole server: it also affects what you build elsewhere. |

### Worker: alerts and monitoring

| Variable              | Default       | What it does and when to touch it                                                                                                                                   |
| --------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DISCORD_WEBHOOK_URL` | empty         | Where to send alerts. It is a secret. Only Discord `https` addresses are accepted: with another one, the worker does not start. Empty: only shown in the dashboard. |
| `METRICS_CONCURRENCY` | `4`           | Containers measured at the same time (1–32).                                                                                                                        |
| `PLATFORM_CONTAINERS` | `launchpad-*` | Containers the _Server_ page groups as part of Launchpad. It only changes how they are shown.                                                                       |

### Worker: internal networks

They must be `/16` and not clash with other networks on the server. Change them **before the first deploy**: existing
networks keep their range.

| Variable               | Default         | For                                                         |
| ---------------------- | --------------- | ----------------------------------------------------------- |
| `APP_SUBNET_POOL`      | `10.202.0.0/16` | One network per app.                                        |
| `DB_SUBNET_POOL`       | `10.203.0.0/16` | One network per managed database.                           |
| `EXTERNAL_SUBNET_POOL` | `10.204.0.0/16` | One network per [external route](usage.md#external-routes). |

Launchpad's internal network (`10.201.0.0/24`) is not changed with a variable: it is written in the compose file and in
the firewall script.

## Set by the compose file

In production, writing them in `.env` has no effect.

| Variable                       | Value                        | Service        | For                                                                             |
| ------------------------------ | ---------------------------- | -------------- | ------------------------------------------------------------------------------- |
| `NODE_ENV`                     | `production`                 | API and worker | Execution mode.                                                                 |
| `API_HOST`                     | `0.0.0.0`                    | API            | Listens in its container. It is not published on the server.                    |
| `TRUST_PROXY`                  | `10.201.0.2`                 | API            | Only IP, Caddy's, trusted to say who the visitor is.                            |
| `BACKUPS_DIR`                  | `/var/lib/launchpad/backups` | API and worker | Database backups (volume `launchpad_lp-backups`).                               |
| `IMPORTS_DIR`                  | `/var/lib/launchpad/imports` | API and worker | Dumps uploaded to import (volume `launchpad_lp-imports`).                       |
| `BUILD_ROOT`                   | `/var/lib/launchpad/builds`  | Worker         | Temporary folder for builds (volume `launchpad_lp-builds`).                     |
| `HOST_PROC_PATH`               | `/host/proc`                 | Worker         | Where it reads the server's CPU and RAM from.                                   |
| `HOST_DISK_PATH`               | `/host/diskprobe`            | Worker         | Folder used to measure the disk (`/var/lib/launchpad/diskprobe` on the server). |
| `LP_ADMIN_LISTEN`              | `10.201.0.2:2019`            | Caddy          | Address of its admin API, only on the internal network.                         |
| `LP_PANEL_API`, `LP_PANEL_WEB` | `api:4000`, `web:80`         | Caddy          | Where it forwards the dashboard to.                                             |
| `POSTGRES_USER`, `POSTGRES_DB` | `launchpad`                  | Postgres       | Launchpad's user and database.                                                  |

- **`API_PORT`** (`4000`) is read from `.env`, but don't change it: Caddy looks for the API on 4000 and the dashboard
  would stop working.
- **`CLOUDFLARE_API_TOKEN`** reaches the API and the worker empty, and **`DISCORD_WEBHOOK_URL`** reaches the API empty.
  Only whoever uses each secret has it.

## Development and tests only

Not used on a server. The local environment has its own [`.env.example`](../.env.example), with other values.

| Variable                                                                        | For                                                                                      |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `CADDY_ADMIN_HOST`                                                              | Worker: `Host` header to reach Caddy's admin API through a published port.               |
| `DATABASE_URL_TEST`, `REDIS_URL_TEST`                                           | Database and Redis for tests. **They are emptied on every test.**                        |
| `VITE_API_PROXY`                                                                | Dashboard in development: which API it forwards to (`http://127.0.0.1:4000`).            |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD`                                              | Create the administrator without prompts. Also works on a server, for that command only. |
| `LP_WEBHOOK_SECRET`                                                             | Secret used to sign a test delivery.                                                     |
| `LP_TEST_EXTERNAL_DATABASE_URL`, `LP_TEST_GITHUB_TOKEN`, `LP_TEST_PRIVATE_REPO` | Enable optional tests.                                                                   |

How they are used: [Development](development.md).

## Changing the MASTER_KEY

Do it if you think someone has seen it. It does not interrupt the apps, and if something fails nothing is changed.

1. Make an [external copy](backups.md#external-copy).
2. Generate the new key with `openssl rand -base64 32` and store it in your password manager. **Keep the old one too**:
   the backups you already have are still encrypted with it.
3. In `.env`, put the new one in `MASTER_KEY` and the previous one in `MASTER_KEY_PREVIOUS`.
4. Apply and re-encrypt everything:

   ```bash
   lp up -d api worker
   lp run --rm api node dist/scripts/rotate-keys.mjs
   ```

   You should see how many secrets were re-encrypted and, at the end, a message starting with `Done.` saying you can
   remove `MASTER_KEY_PREVIOUS`. If it says the rotation was aborted and nothing changed, stop: the message explains
   what is wrong.

5. Delete the `MASTER_KEY_PREVIOUS` line from `.env` and apply again: `lp up -d api worker`.

This protects **stored** secrets. If someone had the key and also a copy of the database, also change the secrets
themselves: GitHub tokens, passwords and your apps' keys.

## If something does not start

The API and the worker check their variables on startup. If one is wrong, they stop and say which, without showing its
value:

```bash
lp logs --tail 20 api worker
```

```text
Invalid environment configuration:
  - DISCORD_WEBHOOK_URL: Must be a Discord webhook URL (https://discord.com/api/webhooks/...)
```

Caddy does the same, with messages starting with `lp-caddy:`: `docker logs --tail 20 launchpad-caddy`. Fix the variable
and run `lp up -d` again. More cases in [Troubleshooting](troubleshooting.md#startup).
