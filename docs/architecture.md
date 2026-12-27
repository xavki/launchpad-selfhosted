# Architecture

How Launchpad is built inside and why. You don't need to read this to install or use it: start with
[install.md](install.md) and [usage.md](usage.md). The security measures are in [security.md](security.md).

- [Overview](#overview)
- [Decisions and what they cost](#decisions-and-what-they-cost)
- [Queues and locks](#queues-and-locks)
- [How an app is built](#how-an-app-is-built)
- [Deploy states](#deploy-states)
- [Version switch without downtime](#version-switch-without-downtime)
- [Recovery after a crash](#recovery-after-a-crash)
- [GitHub webhooks](#github-webhooks)
- [Rollback](#rollback)
- [Environment variables](#environment-variables)
- [Managed databases](#managed-databases)
- [Monitoring, logs and alerts](#monitoring-logs-and-alerts)
- [Networks](#networks)
- [External routes](#external-routes)
- [Caddy](#caddy)
- [Image cleanup](#image-cleanup)
- [How it is tested](#how-it-is-tested)
- [What it would take to grow](#what-it-would-take-to-grow)

## Overview

```mermaid
flowchart LR
  user(["Browser"]) -->|"443"| caddy["Caddy<br/>HTTPS and routes"]
  github(["GitHub"]) -->|"signed webhook"| caddy
  caddy --> web["Dashboard<br/>static files"]
  caddy --> api["API<br/>Fastify"]
  caddy --> app["Your app"]
  api --> pg[("PostgreSQL<br/>source of truth")]
  api -->|"enqueues"| redis[("Redis<br/>queues and live logs")]
  redis --> worker["Worker<br/>the only one touching Docker and Caddy"]
  worker --> pg
  worker -->|"changes routes"| caddy
  worker -->|"socket"| docker["Docker Engine"]
  docker --> app
  docker --> appdb[("The app's<br/>PostgreSQL")]
  app --> appdb
  worker -->|"alerts"| discord(["Discord"])
```

| Piece      | What it does                                                                          | Code              |
| ---------- | ------------------------------------------------------------------------------------- | ----------------- |
| Dashboard  | React web. They are static files: everything goes through the API                     | `apps/web`        |
| API        | Session, projects, deploys and webhooks. Stores what has to be done and enqueues it   | `apps/api`        |
| Worker     | Clones, builds, starts, changes routes, makes backups, measures and alerts            | `apps/worker`     |
| PostgreSQL | Says what must be running. Also stores the history, deploy logs and encrypted secrets | `packages/db`     |
| Redis      | Job queues (BullMQ) and whatever is live: logs, metrics                               |                   |
| Caddy      | Receives all traffic, provides HTTPS and distributes it                               | `infra/caddy`     |
| Shared     | Types, validation rules and encryption used by the others                             | `packages/shared` |

## Decisions and what they cost

| Decision                                                         | Why                                                                                                      | What it costs                                                                               |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| The API touches neither Docker nor Caddy                         | Whoever receives Internet requests cannot control the server: the Docker socket is equivalent to root    | Every action goes through a queue. The API answers "accepted", not "done"                   |
| A single worker, the only one writing to Docker and Caddy        | There are never two changes at once on the same containers, and an in-memory lock is enough to ensure it | A deploy waits for the previous one, even from another project. No good for several servers |
| PostgreSQL is the source of truth; Docker and Caddy adjust to it | After a crash you always know what should be there                                                       | It has to compare and correct periodically                                                  |
| Jobs are not retried on their own                                | Blindly repeating half a deploy or half a restore is worse than looking at how it ended up and deciding  | Each operation needs its own recovery                                                       |
| Caddy is configured through its Admin API                        | Changing a route is a single operation, without writing files or restarting                              | Routes live in memory: if Caddy restarts, they have to be put back                          |
| A wildcard certificate (`*.example.com`) through DNS             | Publishing an app requests no certificate, and port 80 is not needed                                     | You depend on Cloudflare and on its token staying valid                                     |
| BuildKit from the command line; everything else with `dockerode` | `dockerode` builds with Docker's old system, which is obsolete and does not support BuildKit syntax      | A process has to be launched and watched (`apps/worker/src/docker-build.ts`)                |
| One Docker network per project                                   | One app cannot see the others                                                                            | Caddy has to be in all of them                                                              |
| Live logs with SSE over Redis Streams                            | They go one way over normal HTTP, and on reconnecting they continue from the last line received          | One open connection per viewer. When done, the log is stored in PostgreSQL                  |

## Queues and locks

There is **one worker process with two queues**, and each does one job at a time:

- `builds`: deploys, stop, start, clean up a deleted project and change routes.
- `db`: create databases, backups, restores, imports and passwords. It is separate so a long backup does not hold up
  deploys.

Three protections keep them from stepping on each other:

- **An in-memory lock** (`apps/worker/src/lock.ts`) between `builds` jobs and the periodic reconciliation. The
  reconciliation does not wait: if a job is running, that round only puts back missing routes.
- **A per-project lock** for everything that touches its database.
- **Restoring and deploying exclude each other.** With a deploy in progress you cannot restore or import, and vice versa.
  A push arriving during a restore waits for it to finish. The API checks it when it receives the request
  (`apps/api/src/lib/deploy-guards.ts`) and the worker again before acting, because both can start at the same time.

**If Redis does not respond,** the API waits 3 seconds, answers an error and withdraws the job: something given up as
failed cannot run on its own later. If the API dies right after storing a deploy and before enqueuing it, the worker sees
after a minute that it has no job, marks it as failed and alerts (`apps/worker/src/sweep.ts`).

## How an app is built

`apps/worker/src/pipeline.ts`:

1. **Clones** the branch's latest commit into a temporary directory, which is always deleted when done.
2. **Decides how to build**, looking only at the repository root and in this order: a `Dockerfile`; a `package.json` with
   `start` (Node server) or only with `build` (a website, served by Caddy); an `index.html`. Anything else needs a
   `Dockerfile`.
3. If there is no `Dockerfile`, it **generates one outside the clone** and passes it with `-f`. The repository's files are
   not touched.
4. **Builds** with `docker buildx build`, launched without a shell and with a time limit (15 minutes by default).
5. Tags the image as `launchpad/<project id>:<deploy id>`. It carries the id, not the name, so renaming a project does not
   affect its images.

What is deployed is always the code on the branch **at that moment**, not at the instant it was requested.

## Deploy states

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> building: the worker takes it
  building --> starting: image ready
  building --> discarded: the push no longer applies
  starting --> running: healthy and route switched
  running --> stopped: another version arrives or it is stopped
  stopped --> starting: started again
  queued --> failed
  building --> failed
  starting --> failed
```

| State       | Meaning                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| `queued`    | In the queue                                                                                                     |
| `building`  | Cloning and building. A rollback or applying variables goes through here without building anything               |
| `starting`  | The new container starts and is checked. The previous version keeps serving, except with the "recreate" strategy |
| `running`   | Receives traffic. At most one per project                                                                        |
| `stopped`   | It worked and is no longer running                                                                               |
| `failed`    | It failed at some step. With the normal strategy, the previous version was not touched                           |
| `discarded` | A push discarded on purpose, because the project is stopped or its automatic deploy paused. It is not a failure  |

Two PostgreSQL partial unique indexes prevent a project from having two active or two running deploys, even with
simultaneous requests. The **project's state is not stored**: it is derived from its deploys, so they cannot contradict
each other.

`built` appears in the schema because of very old deploys. It is no longer produced.

## Version switch without downtime

`startRelease()` in `apps/worker/src/runtime.ts`:

```mermaid
sequenceDiagram
  autonumber
  participant O as GitHub or dashboard
  participant A as API
  participant P as PostgreSQL
  participant W as Worker
  participant D as Docker
  participant C as Caddy
  O->>A: signed push or "Deploy" button
  A->>P: deploy in queued state
  A-->>W: job in the queue
  W->>P: building
  W->>D: clone and build the image
  W->>P: starting
  opt with a release command
    W->>D: run it in a temporary container
  end
  W->>D: start the new container
  Note over W,C: The previous version keeps receiving traffic
  loop until it responds or time runs out
    W->>D: check health
  end
  W->>C: point the route to the new container
  W->>P: old to stopped and new to running, in one transaction
  Note over W,D: 5 seconds for requests in progress
  W->>D: delete the previous container
```

**Order matters.** The route is switched first and then confirmed in PostgreSQL. If the worker dies between the two, the
route tells the truth: the new version is already serving, and recovery only has to confirm it. If something fails before
switching the route, the new container is deleted and the previous version stays as it was.

**How it knows the new version works** (`apps/worker/src/health.ts`):

| Case                                | What is checked                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `Dockerfile` generated by Launchpad | HTTP request to the project's healthcheck path. A 2xx or 3xx counts                                                             |
| Own `Dockerfile` with `HEALTHCHECK` | Whatever that `HEALTHCHECK` says                                                                                                |
| Own `Dockerfile` without it         | A small container on the project's network makes an HTTP request. Any response counts                                           |
| If that probe cannot run            | Only that the process stays alive for a few seconds. **It does not prove it serves requests**, and the log and dashboard say so |

The limit is 60 seconds (`HEALTH_TIMEOUT_SECONDS`). A restart during startup counts as a failure, so the restart policy
does not hide an app that keeps crashing.

**Release command.** It is for migrations. It runs in a temporary container, before starting the new version, with its
variables and database. If it fails, the new version does not start and the previous one stays. Whatever the migration
had already changed in the database is not undone.

**"Recreate" strategy.** For apps that cannot run two copies at once. It stops the previous version before starting the
new one, so there **is downtime**. If the new one fails, it starts the previous one again.

**Limits of "without downtime":**

- **WebSockets, SSE and long downloads are cut.** Caddy reloads its configuration on every route change, also of another
  project, and according to its documentation that closes open WebSockets. Launchpad has not measured it with a real one.
  Other requests in progress have 30 seconds to finish. Clients have to reconnect.
- **For a few seconds two versions coexist**, with twice the memory. What the app keeps in memory or on its disk is not
  shared, and is lost on every deploy: there are no volumes for apps.
- **Migrations must be compatible with the previous version**, which keeps running while they are applied.

## Recovery after a crash

`apps/worker/src/sweep.ts` and `apps/worker/src/reconcile.ts`. An interrupted job is not repeated: on startup, the worker
looks at what state each deploy was left in and what there really is in Docker and Caddy.

```mermaid
flowchart TD
  boot["The worker starts"] --> state{"How was the<br/>deploy left?"}
  state -->|"queued"| job{"Still in<br/>the queue?"}
  job -->|"yes"| run["It runs"]
  job -->|"no"| alert["failed, with alert"]
  state -->|"building"| alert
  state -->|"starting"| route{"Does the route point<br/>to the new version<br/>and is it alive?"}
  route -->|"yes"| commit["Confirmed: running"]
  route -->|"no, and it is new"| failed["Its container is deleted: failed, with alert"]
  route -->|"no, but it had already worked"| stopped["Its container is deleted: stopped"]
  alert --> rec["Reconcile containers and routes with PostgreSQL"]
  commit --> rec
  failed --> rec
  stopped --> rec
```

**Reconciliation** repeats every 30 seconds (`RECONCILE_INTERVAL_SECONDS`):

- Puts back missing routes. If Caddy restarts, its routes come back on that round even if a build is running.
- Starts a container that should be running and is stopped. If someone deleted it by hand, it does not recreate it: it
  alerts.
- Removes containers of old versions.
- Deploys the pushes left pending.

Three rules keep it from doing harm:

- **It does not touch a project that is switching version.**
- **It does not delete what it does not recognize.** A container of a project that is not in PostgreSQL is only reported in
  the log. If the database appeared empty because of a configuration mistake, deleting "the leftovers" would take every
  app with it.
- **It does not rewrite a route that is already correct.** Every write reloads Caddy and cuts WebSockets.

**Proof:** `crash.test.ts` kills the worker with `kill -9` before switching the route, between the switch and the
confirmation, right after confirming, and during a rollback. In each case it checks which version remains and that you can
deploy again.

**Stopping the worker cleanly:** on receiving the signal it waits for the job in progress. The compose file gives it 2
minutes. A longer build is cut off, and ends up failed. Nor does it wait if PostgreSQL or Redis stopped earlier, as when
the server restarts: the job needs them, and they would not come back until the worker finished.

**What does not recover on its own:**

- If Docker hangs without responding, the worker waits with it until someone restarts it.
- When deleting a project, each cleanup step is retried for half a minute. If PostgreSQL, Docker or Caddy take longer to
  come back, what is left stays. The log says so on every reconciliation and
  [it is removed by hand](troubleshooting.md#leftovers-of-a-deleted-project).

## GitHub webhooks

`apps/api/src/routes/webhooks.ts`. The API checks the signature, applies the filters (branch, repository, automatic deploy
on, project running), enqueues and answers. It does not wait for the deploy: GitHub considers a delivery failed after 10
seconds.

- **The branch's latest commit is built, never the one the message says.** The delivery id is not signed, so someone who
  captured one could replay it. This way, the most they achieve is redeploying what is already there.
- **Several pushes in a row end in just one more deploy.** If one arrives with a deploy in progress, the project is
  marked, and when it ends the most recent code is deployed once.
- **A delivery that could not be enqueued can be redelivered** from GitHub: it is handled as if new. Those already
  processed do nothing.

The signature, the limits and why the checks are in that order are in [security.md](security.md#github-webhooks).

## Rollback

A rollback is a **new deploy that reuses an old image**. It neither clones nor builds, and goes through the same switch
without downtime and the same recovery.

- It uses the image, port and healthcheck path that version worked with, because the project's may have changed.
- It uses the **current** runtime variables. If a secret was changed because it had leaked, the old one does not come
  back. Build variables are the ones left inside the image.
- It **pauses automatic deploys** in the same transaction. Otherwise, the next push would undo the rollback.
- Only versions that did work and whose image is still on the server are offered. 3 per project are kept
  (`IMAGES_KEEP_PER_PROJECT`).
- **It does not undo migrations or change data.** If some release command ran after that version, the log warns.

## Environment variables

There are two kinds. **Runtime** ones only reach the container. **Build** ones are used when building and are public.

- The API encrypts them when storing and the worker decrypts them when using them. To build, it passes them as
  `--build-arg NAME` without the value, which goes in the process environment: so it is not visible in the process list.
- **Saving applies nothing.** Each project keeps a change counter and each deploy notes the one it used. If they don't
  match, the dashboard says there are unapplied changes. It is a counter and not a digest of the values, because the
  digest of a short secret could be guessed.
- **"Apply"** creates a deploy that reuses the running image with the new variables. If build ones changed, a full deploy
  is needed.
- The worker reads the variables and the counter in a single query, so as not to mix values from before and after a
  change.

## Managed databases

Each project can have its own PostgreSQL, with or without `pgvector`: its own container, a volume and an internal network
it only shares with the app. The address reaches the app as `DATABASE_URL`, or with the name you choose.

**Why one container per project and not one for all.** Each database has its own version, limits and backups, and the
failure of one does not affect the others. In exchange, each one uses its own memory (512 MB cap by default).

**The worker administers it with `docker exec`**, through PostgreSQL's local socket. It does not need to be on its network
or keep the superuser password. There is a catch: when the command's input is closed, Docker also cuts whatever output is
left. So commands that read data from input leave their result in a temporary file, which is read afterwards
(`apps/worker/src/docker-exec.ts`).

**Backups** (`apps/worker/src/db-backup.ts`). They are made with `pg_dump -Fc`, checking first that there is space. Then
it checks that the backup's index can be read and stores its sha256. That does not prove it restores well: to know that,
you have to restore it. One is made a day, at 03:00 (`Europe/Madrid` time, fixed). If the worker was stopped at that
time, the hourly check makes it up.

**Restoring and importing** replace all data, so they go in steps:

1. A mandatory backup of what is there now.
2. The file is checked and what is going to be loaded is worked out, **before** deleting anything.
3. The database is emptied in a transaction.
4. It is loaded with the app user, in a single transaction: either everything goes in, or nothing.
5. If it fails, the previous backup is loaded again. If that is not possible either, it is almost always because Docker or
   the database itself are restarting: it stays busy and retries every minute, up to 5 times. Once exhausted, an alert
   fires, the dashboard says so and no backup is removed until one is restored.

**If the worker dies halfway** (`apps/worker/src/db-recovery.ts`):

| Operation         | What it does when it comes back                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| Backup            | Marks it as failed                                                                                            |
| Restore or import | If it had started emptying, loads the previous backup again, with those same attempts. If not, data is intact |
| Version upgrade   | The data stays in its volume. It has to be repeated from the dashboard                                        |
| Password change   | Repeats it                                                                                                    |
| Creation          | It is left failed, with the option to retry                                                                   |
| Deletion          | Finishes it, or leaves the database as it was                                                                 |

**If the container is missing**, another is created on the same volume, without losing data. **If the volume is missing,
the data is lost:** an empty database is created, an alert is sent, and the dashboard asks you to restore a backup.
Scheduled backups from before the loss are not removed meanwhile.

## Monitoring, logs and alerts

Only the worker talks to Docker. It leaves the readings in Redis and the API reads them from there. These readings don't go
through the queues: a long build does not freeze metrics or logs.

| What                        | How often | Detail                                                                                   |
| --------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| App CPU and memory          | 10 s      | One hour is kept. A round does not start if the previous one has not finished            |
| All the server's containers | 15 s      | Up to 200, with a closed list of fields                                                  |
| Database status             | 60 s      | Size and connections                                                                     |
| Disk used by Docker         | 10 min    | It is an expensive query                                                                 |
| An app's logs               | Live      | Only while someone is watching. Up to 100 lines per second, and says how many it skipped |

**Crashes.** The worker listens to Docker events, and only alerts if that deploy is still `running` in PostgreSQL. Since
it changes the state **before** removing a container, what it removes itself never looks like a crash.

**Discord alerts:** failed deploy, container down, repeated restarts (3 in 10 minutes), database down, failed backup and
the test one. At least 15 minutes pass between two identical ones for the same project. If Discord does not respond, the
deploy does not fail: the alert stays in the history as not sent.

## Networks

```mermaid
flowchart TB
  internet(["Internet"])
  subgraph control["lp-control: control network"]
    caddy["Caddy"]
    api["API"]
    web["Dashboard"]
    worker["Worker"]
  end
  subgraph data["lp-data: internal"]
    pg[("PostgreSQL")]
    redis[("Redis")]
  end
  subgraph appnet["lp-…: one per project"]
    app["Your app"]
  end
  subgraph dbnet["ld-…: one per database, internal"]
    db[("The app's PostgreSQL")]
  end
  internet -->|"443"| caddy
  caddy --> api
  caddy --> web
  worker -->|"Admin API"| caddy
  api --> pg
  api --> redis
  worker --> pg
  worker --> redis
  caddy --> app
  app --> db
```

| Network                | Range                    | Who is on it                                           | Internet egress |
| ---------------------- | ------------------------ | ------------------------------------------------------ | --------------- |
| `lp-control`           | `10.201.0.0/24`          | Caddy (always `10.201.0.2`), API, dashboard and worker | Yes             |
| `lp-data`              | Docker chooses it        | Launchpad's PostgreSQL and Redis, API and worker       | No              |
| `lp-<id>`              | A /24 of `10.202.0.0/16` | A project's app and Caddy                              | Yes             |
| `ld-<id>`              | A /24 of `10.203.0.0/16` | A managed database and its app. Not Caddy              | No              |
| `launchpad-ext-<name>` | A /24 of `10.204.0.0/16` | An external service and Caddy (always `.2`)            | No              |

- **Ranges and interface names are fixed** so firewall rules can be written: `lp-*` are apps and `ld-*`, their databases.
  The ranges of apps, databases and external routes can be changed if they clash with your server's.
- **A Docker internal network still has a server IP**, and through it a container can reach its services. `ld-*` ones are
  created with `gateway_mode_ipv4=isolated`, which does not assign it. That is why Docker 28 is needed.
- **Dynamic IPs on `lp-control` come from the upper half of the range.** Otherwise, another container starting first could
  take Caddy's fixed IP, and nothing would work.
- **Docker Desktop does not apply isolation between networks.** It is fine for developing, not for checking it.

What an app can reach and what the firewall rules cut is in [security.md](security.md#networks-and-firewall).

## External routes

They publish on a subdomain a server service that Launchpad does **not** deploy. Caddy provides HTTPS and forwards it over
a network dedicated to that service (`apps/worker/src/external-routes.ts`).

- The service joins the `launchpad-ext-<name>` network from its own compose file. Launchpad never deletes that network,
  because it is not only its own.
- Caddy always has the same IP on it, so the service can trust its headers and nobody else's.
- The target has to exist on that network and **on no other** that Caddy is on. Otherwise, a name like `api` would publish
  Launchpad's own API.
- A subdomain belongs to a project or an external route, never both. The API takes a lock in PostgreSQL when assigning it.
- A route is only removed from Caddy if there is a record that someone deleted it. A database empty by mistake does not
  take down what was already published.

## Caddy

`infra/caddy/`. The base configuration (dashboard, 404 page and HTTPS) comes from a template at startup, and the worker
adds the project routes through the Admin API.

| Mode         | Listens on                          | Certificate                                                |
| ------------ | ----------------------------------- | ---------------------------------------------------------- |
| `local`      | Port 80, without HTTPS              | None                                                       |
| `staging`    | `LP_HTTPS_PORT`, 443 unless changed | Let's Encrypt test wildcard. The browser does not trust it |
| `production` | `LP_HTTPS_PORT`, 443 unless changed | Let's Encrypt wildcard                                     |

`staging` and `production` differ only in the signing authority, and a test checks it. That way everything is tested
without spending Let's Encrypt limits. In those two modes port 80 is neither published nor redirected.

**A bug that was hard to find:** the official Caddy binary carries a file capability to open low ports. With
`CapDrop: ALL`, the kernel may refuse to run a program that asks for a capability it is not going to have, and the
container does not start. It depends on the image version, so it worked in one place and not in another. Launchpad's
images and your websites' use a Caddy without it, and `template-caps.test.ts` builds a website on the worst case and
requires it to respond.

## Image cleanup

Each deploy leaves an image. Every hour, the worker deletes those no longer needed (`apps/worker/src/image-gc.ts`). It
goes with the same lock as deploys, so it never coincides with one.

- **Kept:** those of deploys in progress and running, and the last 3 distinct ones of each project.
- **Only images with the label Launchpad sets are deleted**, and never by force: if a container uses one, Docker refuses.
- The build cache is not touched by default, because it is shared by the whole server. It is enabled with
  `BUILD_CACHE_MAX_AGE_HOURS`.

## How it is tested

The integration tests use real PostgreSQL, Redis, Docker and Caddy. Here almost all bugs are in how those programs
behave, and a mock hides them.

| Claim                                                                    | Where it is checked                                         |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Switching versions under continuous traffic fails no request             | `apps/worker/test/runtime.test.ts`, `rollback.test.ts`      |
| Killing the worker mid version switch leaves nothing half done           | `apps/worker/test/crash.test.ts`, `recovery.test.ts`        |
| An app cannot reach another, Launchpad or the Admin API                  | `apps/worker/test/isolation.test.ts` (on Linux)             |
| A backup restores, and a failure returns the previous data               | `apps/worker/test/db-backup.test.ts`, `db-recovery.test.ts` |
| A fake signature and a project that does not exist are indistinguishable | `apps/api/test/webhooks.test.ts`                            |
| The complete installation works, including a worker crash                | `e2e/instalacion.mjs`                                       |
| The dashboard is usable, by keyboard and on mobile, and says what failed | `apps/web/e2e/` (in a browser, with the API mocked)         |

CI runs them on x64 and ARM64, except the dashboard ones, which it only runs on x64. How to launch them is in
[development.md](development.md).

## What it would take to grow

Launchpad is made for one server and one person. With more, this is what breaks first:

| If there were…  | It would need                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| Two workers     | A distributed lock instead of the in-memory one, and splitting projects between them                             |
| Two APIs        | Request limits in Redis, because now each would count on its own                                                 |
| Several servers | An image registry, because images are now only on the server that builds them, and routes in more than one Caddy |
| Several users   | Per-project permissions and isolating builds, which today share Docker's default network                         |
