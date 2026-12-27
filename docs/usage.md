# Usage guide

For after [installing](install.md). Each section can be read on its own.

- **Publish:** [create a project](#create-a-project) · [which repositories work](#which-repositories-work) ·
  [private repos](#private-repos) · [deploy](#deploy) · [on every push](#deploy-on-every-push) ·
  [go back](#go-back-to-a-previous-version)
- **Configure an app:** [variables](#environment-variables) · [migrations, stages and limits](#full-apps) ·
  [databases](#databases)
- **Watch:** [status, logs and alerts](#status-logs-and-alerts) · [the server](#the-server) ·
  [external routes](#external-routes)
- **Account and projects:** [your password](#your-password) · [stop, edit and delete](#stop-edit-and-delete)

## Create a project

A project links a branch of a repository to a subdomain. In **Projects**, press **New project**:

| Field             | What to enter                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Name              | Lowercase letters, numbers and hyphens. Unique.                                                              |
| GitHub repository | `https://github.com/user/repo`. GitHub only.                                                                 |
| Branch            | The one that gets published. Default: `main`.                                                                |
| Subdomain         | The app will be at `https://<subdomain>.example.com`.                                                        |
| Internal port     | Launchpad passes it to the app in the `PORT` variable. Leave 3000 unless your `Dockerfile` uses a fixed one. |
| Healthcheck path  | The page that must respond correctly before a version is published. Default: `/`.                            |

_Advanced_ is for apps with migrations, stages or more memory: [Full apps](#full-apps).

## Which repositories work

Launchpad looks at the **root** of the repo and uses the first thing it finds:

| If there is…                           | It does this                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `Dockerfile`                           | Builds it as is.                                                                                     |
| `package.json` with a `start` script   | Installs, runs `build` if it exists and starts with `start`. Node 24.                                |
| `package.json` with only a `build` one | Runs `build` and serves the `dist/` folder. Unknown paths return `index.html` (SPA).                 |
| `index.html`                           | Publishes the **whole** repo as a static site, except `.git` and what your `.dockerignore` excludes. |

It uses pnpm, Yarn or npm depending on the lock file it finds. For anything else (Python, Go, PHP, another Node version,
a project in a subfolder…) add a `Dockerfile` at the root. Launchpad never changes the files in your repo.

**What your app must do:**

- **Listen on the port in the `PORT` variable and on all interfaces** (`0.0.0.0`). If it only listens on `localhost`,
  visitors will see a 502 error.
- **Not run as `root`.** Your own `Dockerfile` must end with `USER node`, `USER 1000` or similar. Otherwise it is not
  published.
- **Store nothing on its disk.** Apps have no volumes: every deploy starts with a clean container. Use a
  [database](#databases) or external storage.
- **Speak HTTP**, without a certificate: Launchpad provides HTTPS. No other ports can be published.

## Private repos

1. On GitHub: _Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token_.
   - _Repository access_: **Only select repositories**, and choose only that repo.
   - _Permissions_: **Contents: Read-only**, nothing else.
   - Give it an expiry date and note it: when it expires, deploys will fail.
2. In the project, under _Private repository_, paste the token and press **Save token**. It cannot be seen again, only
   replaced or removed.
3. Deploy. The log says it is cloning with the private repo token.

## Deploy

Press **Deploy**. You will see the log live. With the default strategy, this is what happens:

```mermaid
flowchart LR
  A["Clone the branch"] --> B["Build the image"] --> C["Start the new version"] --> D{"Responds?"}
  D -->|"Yes"| E["Receives visits"] --> F["The old one stops"]
  D -->|"No"| G["Failed: the old one stays"]
```

If something fails, your site stays as it was, and the reason is at the end of the log. The most common ones:
[A deploy fails](troubleshooting.md#a-deploy-fails).

Deploys run one at a time on the whole server: if another is running, yours waits as "Queued".

| Status    | Meaning                                                                        |
| --------- | ------------------------------------------------------------------------------ |
| Queued    | Waiting for its turn.                                                          |
| Building  | Cloning and building. It has 15 minutes.                                       |
| Starting  | The new version is running and being checked for a response.                   |
| Running   | The one visitors get.                                                          |
| Stopped   | It was running and no longer is. If it keeps its image, you can go back to it. |
| Failed    | It was not published.                                                          |
| Discarded | A push with the project stopped or automatic deploys paused.                   |

### How it knows a version is ready

It has 60 seconds to respond. What is asked of it depends on the app, and the deploy page says which:

| Your repo                          | Check                                                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Without a `Dockerfile`             | The healthcheck path must answer 2xx or 3xx.                                                           |
| `Dockerfile` with `HEALTHCHECK`    | Yours decides.                                                                                         |
| `Dockerfile` without `HEALTHCHECK` | `/` is requested over HTTP and any response counts, even an error. Add a `HEALTHCHECK` to be stricter. |

### No downtime or short downtime

In _Edit → Advanced → Version switch strategy_:

- **No downtime (zero-downtime)**, the default. The new version starts while the old one keeps serving. For a few seconds
  both run against the same database: make migrations compatible with the previous version (add first; remove in a later
  deploy).
- **Recreate (short downtime)**, for apps that cannot run two copies at once. It stops the old one before starting the new
  one. The site answers 502 from then until the new one is ready, and that **includes migrations**: if they take five
  minutes, that is five minutes without a site. If something fails before publishing, the old one starts again.

With both, every version switch of any app briefly cuts the open connections (WebSockets, SSE) of **all** of them. The
client must reconnect.

## Deploy on every push

It is enabled under _GitHub webhook_; the steps are in [installation](install.md#9-deploy-on-every-git-push).

- The latest commit of the branch at that moment is built, not the one the push announces.
- Several pushes during a deploy are grouped: when it ends, one more is made with the latest.
- A push to another branch does nothing. Neither does one to a **stopped** project.
- To stop deploying automatically without deleting the webhook, untick _Deploy automatically on every push_.

_Latest deliveries_ says what was done with each push. If GitHub shows an error, see
[The webhook answers 401](troubleshooting.md#the-webhook-answers-401).

## Go back to a previous version

In _Deploy history_, press **Go back** on a stopped version. The same image from back then is run, without building
anything.

- **Automatic deploys are paused**, so the next push does not undo the rollback. When you have fixed it, press **Resume
  automatic deploys**.
- **The database does not go back**, and migrations are not undone. The dashboard warns if there was any in between.
- It uses the current environment variables, not the ones from back then.
- You can only go back to versions that were running and still keep their image: the last three
  ([how to keep more](configuration.md#worker-cleanup)).

## Environment variables

In the project, under _Environment variables_, press **Add variable**, or **Import .env** to paste several at once.

| Scope              | For                                                       | Who can see it?                                                                    |
| ------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `runtime` (secret) | Passwords, API keys, the URL of an external database.     | Only the app. It is never shown again, not even to you.                            |
| `build` (public)   | Values baked in at build time: `VITE_…`, `NEXT_PUBLIC_…`. | Anyone visiting the site, if it ends up in its JavaScript. **Never put a secret.** |

**Saving applies nothing.** "Unapplied changes" appears with the right button:

- **Apply**, if only `runtime` variables changed: it starts the same image again with them.
- **Deploy again**, if any `build` one changed: it has to be built again.

Good to know:

- With your own `Dockerfile`, declare each `build` variable with `ARG NAME` in the stage that uses it.
- On import, existing ones are overwritten and references like `${OTHER}` are not expanded.
- `PORT`, `HOSTNAME`, `PATH`, `HOME` and names starting with `LD_`, `LAUNCHPAD_` or `LP_` are reserved.
- In the logs the dashboard shows, values are replaced with `[oculto:NAME]` (_oculto_ means hidden). It is a help, not a
  guarantee: values shorter than 6 characters are not hidden, nor are ones the app prints transformed.
- A project holds 100 variables, up to 32 KB each and 64 KB in total.

## Full apps

In _Edit → Advanced_, for apps with a multi-stage `Dockerfile`, migrations or more resources.

### Dockerfile stage

In _Dockerfile stage (build target)_, the name of the stage that is published (`FROM … AS web` → `web`). Empty, the last
one. If it does not exist, the deploy fails and lists the ones there are.

### Migrations (release command)

A command run **once per deploy**, before the new version receives visits. If it ends with an error or runs out of time,
the deploy fails and the new version is not published.

For example, with this `Dockerfile`:

```dockerfile
FROM node:24-alpine AS base
WORKDIR /app
COPY --chown=node:node . .
RUN npm ci
USER node

FROM base AS migrate
CMD ["node", "scripts/migrate.js"]

FROM base AS web
CMD ["node", "server.js"]
```

| Field               | Value                            |
| ------------------- | -------------------------------- |
| Dockerfile stage    | `web`                            |
| Release image stage | `migrate`                        |
| Release command     | (empty: uses that stage's `CMD`) |

- **Without a separate stage**, leave the second one empty and write the command in _Release command_, **one argument per
  line** and without a shell: `node` on the first line and `scripts/migrate.js` on the second.
- It receives the same `runtime` variables and reaches the same database as the app. It does not receive `PORT`.
- It has 300 seconds; you can set between 10 and 1800 in _Release timeout (s)_.
- It does not run when going back to a previous version, or when pressing **Apply** or **Start**.

### CPU and memory limits

By default, 0.5 CPU and 512 MB of RAM. In _CPU_ and _RAM (MB)_ you can set others, up to 2 CPU and 2048 MB
([how to raise that cap](configuration.md#worker-app-limits)).

An app that goes over memory is stopped and restarted. You will see it under _Monitoring_, in the last crash, and in an
alert.

When you change limits or strategy, the running version keeps the previous ones until you press **Apply**.

## Databases

One PostgreSQL 17 per project. Only its app can reach it: it has no open ports, not even on the server.

### Create

In the project, under _Database_:

1. Choose the type. **PostgreSQL 17** is the usual one; **PostgreSQL 17 + pgvector**, for vector search. It cannot be
   changed later.
2. Leave ticked the option to inject the URL into the app as `DATABASE_URL`, or change the name if your app expects
   another.
3. Press **Create database** and wait until it is ready.
4. The app gets the URL on the next deploy, or when you press **Apply** on the variables.

The URL is shown without the password, because it is useless outside that app. It has no TLS: if your library requires
it, turn it off.

### Back up and restore

- A daily backup is made on its own. **Back up now** makes another one right away, and **Download** gives it to you as a
  file.
- **Restore** replaces **all** data with the backup's. It first backs up what is there and, if something fails, leaves the
  database as it was. While it runs, the app may return errors.

> Backups are on the same disk as the database. So you don't lose them with the server, also set up the
> [external copy](backups.md#external-copy).

### Import a database

**Import a dump** replaces all data with that of a file, with a backup beforehand. It only accepts `pg_dump`'s own format,
from PostgreSQL 17 or earlier:

```bash
pg_dump -Fc --no-owner --no-acl -d my_database > copy.dump
```

**Do you have a `.sql` file?** Load it into a temporary PostgreSQL and take the dump from there. Only do this with files
you trust, because a `.sql` can contain commands that run when it is loaded:

```bash
docker run -d --name conversion -e POSTGRES_PASSWORD=temporary postgres:17-alpine
until docker exec conversion pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
docker exec -i conversion psql -U postgres < copy.sql
docker exec conversion pg_dump -U postgres -Fc --no-owner --no-acl -d postgres > copy.dump
docker rm -f -v conversion
```

`role "…" does not exist` warnings are normal. If the `.sql` creates its own database, put its name instead of the second
`postgres` in the `pg_dump` line (`-d postgres`).

The maximum size is 1 GB ([how to raise it](configuration.md#api)), and you need free space on the server.

### Move an app's database

From a container of yours to a managed one, with the app already deployed on Launchpad:

1. At the source, check the version: `docker exec <container> postgres --version`. It must be 17 or earlier.
2. In the project, create the database **without** ticking URL injection: the app keeps using its own.
3. Stop the app, so nothing is written in between, and take the dump:

   ```bash
   docker exec <container> sh -c \
     'pg_dump -Fc --no-owner --no-acl -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > app.dump
   ```

4. **Import a dump** → choose `app.dump`. The database log should say the dump was imported.
5. Delete your `DATABASE_URL` variable, tick the injection option and press **Deploy**.
6. Check the data in the app. Keep the old database, stopped, for a few days before deleting it.

### Password, version and deletion

- **Rotate password** creates a new one and starts the app again with it. For a few seconds, its new connections fail.
- **Upgrade** appears when your Launchpad version brings a newer PostgreSQL 17. It makes a backup and recreates the
  container: a few seconds without a database.
- **Moving to another major version** is not automatic: download a backup, delete the database, create it again and import
  the backup. Today Launchpad only includes 17.
- **Delete database** asks for the project name and offers a final backup, kept for 30 days.

## Status, logs and alerts

In each project, _Monitoring_ shows whether it is healthy, its restarts, CPU and memory over the last hour, and why it
last went down. **View live logs** shows what the app prints, starting from the last 200 lines.

**Alerts.** They appear under _Alerts_ and, if you [set it up](install.md#10-discord-alerts-optional), reach Discord:

| Alert             | When                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------- |
| Failed deploy     | A deploy is not published.                                                            |
| Container down    | An app stops on its own, exceeds its memory limit or stops answering its healthcheck. |
| Repeated restarts | Three or more restarts in 10 minutes.                                                 |
| Database down     | A database stops, does not respond or has lost its data.                              |
| Failed backup     | A backup could not be made.                                                           |

The same alert for a project is not repeated within 15 minutes. **Mute alerts**, in the project, turns them off for it.

**Nobody warns you about this:** a nearly full disk, a certificate or token about to expire, and Launchpad itself or the
server going down. For the last one, use an external service that checks every few minutes your app's address and
`https://launchpad.example.com/api/health`, which answers `{"status":"ok"}`.

## The server

**Server** shows the machine's CPU, memory and disk, and **all** its containers, including those that are not
Launchpad's. They are only watched: nothing is started or stopped from here.

- Security warnings flag those with a port open to anyone, the Docker socket, privileges or the server's network.
  Launchpad's show up too: Caddy publishes port 443 and the worker uses the Docker socket.
- Logs of a foreign container are off. **Enable logs…** shows them **as they are**: Launchpad does not know its secrets
  and cannot hide them. It is recorded, and **Disable logs** turns them off again.

## External routes

To give an HTTPS subdomain to a container on this server that Launchpad does not deploy.

1. In **External routes**, press **New route**:

   | Field             | Example      | What it is                                                     |
   | ----------------- | ------------ | -------------------------------------------------------------- |
   | Subdomain         | `blog`       | It will be at `https://blog.example.com`.                      |
   | Dedicated network | `blog`       | Launchpad creates the network `launchpad-ext-blog`.            |
   | Target container  | `blog-web-1` | Its name, or an alias on that network. An IP is not allowed.   |
   | Port              | `8080`       | The HTTP port **inside** the container. No need to publish it. |

   At first it will say it is not applied: the target still has to be connected.

2. In that service's `docker-compose.yml`, add the network without removing the one it has:

   ```yaml
   services:
     web:
       networks: [default, launchpad]

   networks:
     launchpad:
       name: launchpad-ext-blog
       external: true
   ```

3. Apply with `docker compose up -d` in that service. Within half a minute, the route becomes active.

- **The visitor's IP** arrives in `X-Forwarded-For`. Configure your service to trust only the _Caddy IP_ shown by the
  route: it is fixed.
- Put the subdomain in [`RESERVED_SUBDOMAINS`](configuration.md#api-and-worker) so that no project takes it.
- When you delete a route, Caddy disconnects from the network, but the network stays: deleting it would stop your service
  from starting. Once you also remove it from its compose file: `docker network rm launchpad-ext-blog`.

## Your password

The session lasts 7 days. To change the password, or if you have forgotten it, on the server:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
lp run --rm api node dist/scripts/create-admin.mjs --reset
```

It asks for the new password twice. You should see a message saying the password was updated and sessions closed: you have
to sign in again on every device. There is no two-factor authentication, so use a long, unique password.

## Stop, edit and delete

- **Stop** halts the app: its address answers 503 with "Application stopped". Pushes do not deploy it. **Start** brings it
  back without building anything.
- **Edit** changes any field. The subdomain changes **on save**, and the old one stops working. Branch, port and
  healthcheck apply on the next deploy.
- **Delete** removes the project with its variables, webhook, history and database. Leave the final backup ticked if you
  want to keep the data for 30 days: it will appear at the end of the project list. Delete the webhook on GitHub too.
