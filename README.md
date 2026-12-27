# Launchpad

[![CI](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml/badge.svg)](https://github.com/xavki/launchpad-selfhosted/actions/workflows/ci.yml)

**Deploy your own apps to your server with `git push`.** A personal mini-Vercel, for a single administrator.

_The dashboard and server messages are in English, with Spanish available. The guides in `docs/` are still in Spanish._

You run `git push`. Launchpad clones the repository, builds the image, starts the new version next to the previous one
and checks that it responds. Only then does it switch the traffic over, at `https://<name>.your-domain`. If something
fails, it keeps serving the version that was already working.

**Status: finished, in maintenance.** 1.0.0 has everything it was going to have. From here on there are only bug and
security fixes.

![Project list in the dashboard](docs/img/projects.jpg)

![Live log of a deploy](docs/img/deploy-logs.jpg)

![App monitoring: status, CPU, memory and logs](docs/img/monitoring.jpg)

## Who it is for, and who it is not

**It fits** if you have a Linux server with Docker and a domain on Cloudflare, and you want to publish **your own
GitHub repositories** on it without depending on an external platform.

**It does not fit** if you need:

- several users or teams;
- to run code that isn't yours: a build is not isolated from the server;
- more than one server;
- multi-container apps (Docker Compose) or apps that store files on disk.

## What it does

| Feature                   | Details                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **Deploys**               | On every push to the chosen branch, or with a button. Uses your `Dockerfile`; without one, detects Node and static sites |
| **Zero-downtime switch**  | The new version gets traffic only once it responds. There is a stop-first strategy for apps that can't run two copies    |
| **Rollback**              | Go back to a previous version in one click, without building it again                                                    |
| **HTTPS**                 | A wildcard certificate that renews itself. Publishing a new app doesn't request another one                              |
| **Variables and secrets** | Encrypted with AES-256-GCM. The token for private repositories too                                                       |
| **PostgreSQL**            | One per project in one click, with `pgvector` if you want it. Daily backup, download, restore and import                 |
| **Migrations**            | A command that runs before each version. If it fails, nothing is deployed                                                |
| **Logs and monitoring**   | Live build and app logs. CPU, memory and status of each app and of the server                                            |
| **Discord alerts**        | Failed deploy, app down, repeated restarts, database down or failed backup                                               |
| **External routes**       | Publish, with the same HTTPS, a server service that Launchpad doesn't deploy                                             |

## How it is built

```mermaid
flowchart LR
  user(["Browser"]) -->|"443"| caddy["Caddy<br/>HTTPS and routes"]
  github(["GitHub"]) -->|"signed webhook"| caddy
  caddy --> panel["Dashboard and API"]
  caddy --> app["Your apps<br/>one network each"]
  panel --> pg[("PostgreSQL")]
  panel -->|"enqueues"| redis[("Redis")]
  redis --> worker["Worker"]
  worker --> pg
  worker -->|"builds and starts"| docker["Docker"]
  worker -->|"updates routes"| caddy
  docker --> app
```

- **What is exposed to the Internet does not control Docker.** The API records in PostgreSQL what needs to be done and
  enqueues it. Only the worker, which publishes no ports, has access to Docker and the routes.
- **It recovers from a crash halfway through a deploy.** On restart it compares what PostgreSQL says with what is in
  Docker and Caddy. A test kills it with `kill -9` at four different moments
  ([crash.test.ts](apps/worker/test/crash.test.ts)).
- **"Zero downtime" is tested with traffic.** A test sends requests non-stop during the version switch and requires
  that none fail ([runtime.test.ts](apps/worker/test/runtime.test.ts)).
- **Apps run unprivileged.** No root, no capabilities and each one on its own network. The tests verify this by running
  commands inside a deployed app ([isolation.test.ts](apps/worker/test/isolation.test.ts)).
- **Integration tests use the real services:** PostgreSQL, Redis, Docker and Caddy, on x64 and ARM64. CI also installs
  the whole platform from scratch and uses it ([instalacion.mjs](e2e/instalacion.mjs)).

Strict TypeScript everywhere: Fastify, BullMQ and Drizzle on the server; React, Vite, Tailwind and shadcn/ui in the
dashboard. The reasoning behind each decision, and what it costs, is in [docs/architecture.md](docs/architecture.md).

## Why not Coolify, Dokploy or CapRover

**For almost everyone they are a better choice.** All three support more than one server and several types of database,
and have a community behind them. Coolify and Dokploy also have teams, two-factor authentication, Docker Compose and
backups to external storage. Launchpad has none of that.

Launchpad is smaller and starts from different decisions (compared in December 2026):

- **The dashboard does not control Docker.** [Dokploy](https://dokploy.com/install.sh) and
  [CapRover](https://caprover.com/docs/installation/manual) mount its socket, and
  [Coolify](https://coolify.io/docs/core/security-model) stores the SSH keys of the servers.
- **Each app has its own network from the start.** In all three they share one by default
  ([Coolify](https://coolify.io/docs/core/networking-in-coolify), except with Compose;
  [Dokploy](https://dokploy.com/blog/v0-30-0-networks-management-dns-and-vault-providers-concurrent-builds-and-env-encryption),
  which lets you change it; and [CapRover](https://caprover.com/docs/applications)).
- **Zero-downtime switching needs no configuration**, and whenever possible it checks that the app responds. In
  [Dokploy](https://docs.dokploy.com/docs/core/applications/zero-downtime) you have to set it up, and
  [Coolify](https://coolify.io/docs/applications/deployments/rolling-updates) accepts a container without a
  healthcheck as soon as it starts. [CapRover](https://caprover.com/docs/scaling) also switches without downtime by
  default, except for apps with data.

## Try it locally

On a Linux machine with Docker 28 or later and port 80 free, with no domain and no HTTPS. The first time it builds the
images, which takes a few minutes. It has not been tested with Docker Desktop (Windows or macOS).

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
install -m 600 /dev/null .env
cat > .env <<EOF
LP_BASE_DOMAIN=localhost
LP_TLS_MODE=local
LP_HTTPS_PORT=80
LP_HTTPS_BIND=127.0.0.1
WEB_ORIGIN=http://launchpad.localhost
PUBLIC_BASE_URL=http://localhost
PANEL_URL=http://launchpad.localhost
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MASTER_KEY=$(openssl rand -base64 32)
EOF

alias lp='docker compose -f docker-compose.prod.yml'
lp build
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
lp run --rm api node dist/scripts/create-admin.mjs    # asks for username and password
lp up -d --wait
```

On that same machine, open `http://launchpad.localhost` with Chrome, Edge or Firefox, create a project with a public
repository and press «Desplegar» (Deploy). Webhooks don't work this way, because GitHub can't reach your computer. How
to remove everything is in [docs/install.md](docs/install.md).

## Install it on a server

You need:

- Linux on x64 or ARM64, with Docker 28 or later and Docker Compose 2.33.1 or later;
- a domain managed in Cloudflare;
- port 443 free and reachable from the Internet.

In short: point `*.your-domain` at the server, fill in a `.env` with 6 values, build, create the administrator, start
it and add the firewall rules. The step-by-step guide is [docs/install.md](docs/install.md).

CI tests the full installation without HTTPS. With HTTPS and a public domain, its author uses it on his own server; **it
has not been tested on any other server**.

## Security, in short

- Only Caddy publishes a port. PostgreSQL, Redis, Docker and the Caddy configuration are not reachable from outside.
- Webhooks require a signature. The password is stored with argon2id, and the session lives in a cookie that JavaScript
  cannot read.
- An app cannot reach the others or Launchpad's data. Nor the server's services, **if you add the firewall rules** from
  the guide.
- Secrets are hidden in logs, with exceptions: those shorter than 6 characters and those the app transforms.
- **A build can reach server services.** Only build code you trust.
- Whoever controls the worker controls the server, because it has the Docker socket.

Launchpad has not had an external security review. The threat model, each measure and what it does not protect are in
[docs/security.md](docs/security.md). To report a vulnerability: [SECURITY.md](SECURITY.md).

## Known limitations

- **One server, one administrator and no two-factor authentication.** If you want more protection, keep the dashboard
  behind a VPN.
- **Only GitHub, Cloudflare, PostgreSQL and Discord.**
- **One container per app and no volumes.** Whatever the app writes to disk is lost on each deploy.
- **Images that run as root are rejected.** Your `Dockerfile` needs a `USER`.
- **Python and other languages need a `Dockerfile`.** There are templates only for Node and static sites.
- **One deploy at a time on the whole server**, and a running one cannot be cancelled.
- **WebSockets and long connections are cut** when any app switches version.
- **Rollback does not undo migrations** or change the data.
- **Database backups stay on the same disk, unencrypted.** Getting them off the server is up to you:
  [docs/backups.md](docs/backups.md) explains how.
- **If the Cloudflare token expires, the certificate is not renewed and nothing warns you.** The dashboard and the apps
  would stop working when it lapses.

## Documentation

| Document                                           | What it is for                                              |
| -------------------------------------------------- | ----------------------------------------------------------- |
| [docs/install.md](docs/install.md)                 | Install on a server, try it locally and uninstall           |
| [docs/configuration.md](docs/configuration.md)     | All configuration variables                                 |
| [docs/usage.md](docs/usage.md)                     | Daily use: projects, deploys, webhooks, databases           |
| [docs/update.md](docs/update.md)                   | Update and roll back to the previous version                |
| [docs/backups.md](docs/backups.md)                 | What is backed up, how to get it off the server and restore |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Common problems and their solutions                         |
| [docs/architecture.md](docs/architecture.md)       | How it works inside and why                                 |
| [docs/security.md](docs/security.md)               | Threat model, measures and limits                           |
| [docs/development.md](docs/development.md)         | Development environment and tests                           |
| [CHANGELOG.md](CHANGELOG.md)                       | Changes in each version                                     |
| [CONTRIBUTING.md](CONTRIBUTING.md)                 | Which contributions fit                                     |

## License

[MIT](LICENSE). Includes third-party components with their own licenses:
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
