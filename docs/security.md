# Security

What Launchpad protects, how it does it, where it is in the code and what it does **not** protect. If you are looking for
how to report a vulnerability, it is in [SECURITY.md](../SECURITY.md).

Launchpad has not had any external security review. What follows comes from the code and its tests.

- [Threat model](#threat-model)
- [What each process can do](#what-each-process-can-do)
- [App containers](#app-containers)
- [Builds](#builds)
- [Networks and firewall](#networks-and-firewall)
- [Dashboard, session and API](#dashboard-session-and-api)
- [GitHub webhooks](#github-webhooks)
- [Secrets](#secrets)
- [Caddy and the certificate](#caddy-and-the-certificate)
- [Managed databases](#managed-databases)
- [Server page, external routes and alerts](#server-page-external-routes-and-alerts)
- [Known and accepted vulnerability](#known-and-accepted-vulnerability)
- [What it does not protect](#what-it-does-not-protect)
- [How to check it](#how-to-check-it)

## Threat model

There is a single administrator, and only repositories they configure are deployed. Launchpad **is not for running
third-party code**.

The administrator, their browser, the content of their repositories, the server, GitHub, Cloudflare and the downloaded
base images are trusted.

It protects against:

| Attacker                                                     | What they must not achieve                                                                                      |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Someone on the Internet reaching port 443                    | Getting into the dashboard, triggering a deploy or finding out which projects exist                             |
| A compromised app of your own (a dependency, a bug)          | Controlling Docker or the server, changing routes, reading other apps or Launchpad's data, stealing the session |
| Someone with a copy of Launchpad's database, without the key | Reading variables, tokens, webhook secrets or database passwords                                                |

## What each process can do

The API is what receives requests from the Internet, and it does not have the Docker socket. Only the worker has it, and
the worker publishes no port.

| Service             | Secrets it receives                                | Privileges                                                                           |
| ------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `caddy`             | Cloudflare token                                   | The only one publishing a port (443). No root, no capabilities, `no-new-privileges`  |
| `api`               | `MASTER_KEY`, PostgreSQL password                  | No root, no capabilities, `no-new-privileges`, 768 MB of RAM                         |
| `worker`            | `MASTER_KEY`, PostgreSQL password, Discord webhook | **Docker socket, equivalent to root on the server.** It is root inside its container |
| `web`               | None                                               | The dashboard files. No root, no capabilities, `no-new-privileges`, 256 MB of RAM    |
| `postgres`, `redis` | `postgres`, its password; `redis` has none         | Only on `lp-data`, an internal network with no egress or published ports             |

It is in `docker-compose.prod.yml`. `apps/worker/test/runtime-unit.test.ts` checks against the real compose file that
only Caddy publishes a port, that each secret reaches only whoever uses it and that only the worker mounts the socket. No
Launchpad image ships `npm`.

That split reduces the damage, but it has limits:

- Whoever controls the **worker** controls the whole server, and can read any container's secrets.
- Whoever controls the **API** does not have Docker, but does have the `MASTER_KEY`, the database and the queue: they can
  decrypt the projects' secrets and deploy whatever they want.
- The API and the dashboard share the `lp-control` network with Caddy's Admin API, which has no password. Whoever controls
  one of those two containers can change routes, and you must assume they can also reach the Cloudflare token.

`git` and `docker` are launched without a shell and with an allow-listed environment (`safeEnv` in
`apps/worker/src/run-command.ts`), which includes neither the `MASTER_KEY` nor the database URL. `child-env.test.ts`
checks it with a real process.

## App containers

The specification is in `apps/worker/src/container-spec.ts`. Before creating a container, `assertSafeSpec()` reviews the
final result, and the deploy fails if it finds anything forbidden.

| Measure            | What it does                                                                                                      | Exception or limit                                                              |
| ------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| No root            | Rejects the image if its `USER` is root and, after starting, checks the processes' real uid with `docker top`     | The release command container only goes through the first check                 |
| No privileges      | `CapDrop: ALL` and `no-new-privileges`                                                                            | Seccomp and AppArmor are Docker's defaults, with no custom profile              |
| No mounts          | No server paths, no Docker socket, no devices                                                                     | A `VOLUME` in the image creates an anonymous volume, deleted with the container |
| Own namespaces     | Shares no network, processes or IPC with the server or another container                                          | The Linux kernel is the same for all                                            |
| No published ports | The only way in is Caddy                                                                                          |                                                                                 |
| Limits             | 0.5 CPU, 512 MB without swap, 256 processes and logs of 10 MB × 3. Each project can raise up to 2 CPU and 2048 MB | Disk has no cap: the app can write to its container's filesystem                |

Per-project caps are applied by the worker, without trusting what the database says.

**Tests.** `runtime-unit.test.ts` breaks each rule and checks it is rejected. `isolation.test.ts` runs commands inside a
real container: the user is not 0, effective capabilities are zero and there is no `docker.sock`. `runtime.test.ts`
deploys an image with another user name but uid 0 and checks it is rejected.

Before stopping or deleting a container, network or volume, the worker checks its exact name and labels. If something
does not match, it does not touch it: there may be containers on the server that are not Launchpad's.

## Builds

**A build is not isolated like an app.** It runs the repository's code and its dependencies on Docker's default network
(`docker0`):

- It can reach server services listening on all interfaces, and ports published by other containers.
- It has no CPU or memory limit. Only time cuts it off: 15 minutes by default (`BUILD_TIMEOUT_MINUTES`).
- With the firewall rules it cannot reach cloud metadata (`169.254.169.254`, port 80), except what Docker itself
  downloads with an `ADD http://…`, which does not go out through that network.

It cannot reach Caddy's Admin API, other apps or databases, because they are on other networks. Nor does it receive
secrets: only variables marked as "build", which are public.

That is why a repository that is not yours must not be built here.

## Networks and firewall

Each project has its own network, and each managed database another. The full map is in
[architecture.md](architecture.md#networks).

| From an app to…                                   | Does it reach?                                      |
| ------------------------------------------------- | --------------------------------------------------- |
| Its own managed database                          | Yes                                                 |
| Another app or another project's database         | No                                                  |
| Launchpad's PostgreSQL and Redis                  | No                                                  |
| Caddy's Admin API                                 | No                                                  |
| Services of the server itself (SSH, a database…)  | No **if the rules are in place**; without them, yes |
| Cloud metadata                                    | No **if the rules are in place**; without them, yes |
| Ports published by other containers on the server | **Yes**, unless you enable the optional rule        |
| The Internet and the server's local network       | **Yes**                                             |

The first part is enforced by Docker. What depends on the server is set by the rules in
`infra/host/launchpad-iptables.sh`, which are installed by hand (they are in the [installation guide](install.md)):

| Rule                                                               | What it cuts                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `INPUT -i lp-+ DROP`                                               | From apps to the server's services                                               |
| `INPUT -i ld-+ DROP`                                               | The same through their database network                                          |
| `DOCKER-USER -i lp-+ -d 169.254.0.0/16 DROP`                       | From apps to cloud metadata, which can hand out server credentials               |
| `DOCKER-USER -i lp-+ -d 10.201.0.0/24 DROP`                        | From apps to the control network. Reinforces what Docker already does            |
| `DOCKER-USER -i docker0 -d 169.254.169.254 -p tcp --dport 80 DROP` | From builds to cloud metadata                                                    |
| `DOCKER-USER -i lp-+ … --ctstate DNAT DROP` (optional)             | From apps to ports published by other containers. Enabled with `LP_BLOCK_DNAT=1` |

The last one is optional because it also cuts calls from one app to other services on the server through their public
domain. Enable it if there are other people's containers with published ports on the server, for example a database.

**Limits of the rules:**

- Nothing warns you if they are missing. Check them with the script below after installing, and after changing the network
  or Docker.
- They are applied after Docker starts, so when the server restarts there are a few seconds without them.
- They are only `iptables` and only IPv4. The networks Launchpad creates do not enable IPv6. They have not been tested
  with `firewalld` or with your own `nftables` rules.
- If the public IP is on an interface of the server itself, the control network rule should also cut calls from an app to
  another app, or to the dashboard, through its public domain. It is a deduction: it has not been tested on such a server.

**Check script.** `sudo sh infra/host/isolation-check.sh` creates two containers and two test networks, looks at the
rules and probes from inside. When done it deletes what it created, and changes no rule. It checks that an app cannot
reach the server (neither through its network nor its database's), the metadata or the Admin API, that it does have DNS,
and that a container on the build network cannot reach the metadata. If the optional rule is missing, it reports it as
`INFO`, not as a failure.

**Docker Desktop does not apply isolation between networks** (checked on Windows). It is fine for developing, not for
checking isolation: the tests that depend on it are skipped there and run on Linux, also in CI.

## Dashboard, session and API

**Password and session** (`apps/api/src/auth/`, `auth.test.ts`):

- The password is stored with argon2id (19 MiB, 2 iterations) and is at least 12 characters. A user that does not exist
  costs the same as a wrong password and gives the same message.
- The session is a random 32-byte value. Only its hash is in the database.
- The cookie is `__Host-lp_session`, with `HttpOnly`, `Secure` and `SameSite=Strict`. It lasts 7 days and does not renew
  itself.
- On sign-out, live logs that were open are cut within about 15 seconds, as long as PostgreSQL responds; otherwise it is
  checked again on the next round.
- There is no second factor. If you want more, restrict access to the dashboard with a VPN.

**Apps are the dashboard's neighbours.** `app.example.com` and `launchpad.example.com` are the same site to the browser,
so `SameSite` is not enough:

- **CSRF:** every data-changing request with a session cookie must come from the dashboard's exact origin (`Origin` or
  `Sec-Fetch-Site`). A request with another `Origin` is always rejected.
- **Planted cookies:** with the `__Host-` prefix, the browser does not accept that cookie from another subdomain.
- **Reserved names:** no project can use `launchpad` or the other reserved subdomains. Add more with
  `RESERVED_SUBDOMAINS`.

**Headers.** The dashboard is served with a strict content policy (`apps/web/Caddyfile`): it only loads its own
resources, runs no inline scripts and no other page can embed it. The exception is inline styles, which are allowed
because the dialogs need them. API responses carry helmet's default headers. **Nothing is added to your apps:** each app
sets its own content policy or HSTS.

**Client IP.** The API only believes `X-Forwarded-For` if the connection comes from Caddy (`TRUST_PROXY`, required in
production; it does not accept `true`, `*` or `/0`). Caddy writes there the IP of whoever connects and deletes other
headers of that kind, so a client cannot fake theirs. If you put another proxy in front, every request will have its IP.

**Limits:**

| What                               | Limit                                                                 |
| ---------------------------------- | --------------------------------------------------------------------- |
| Sign-in attempts                   | 5 per minute and IP                                                   |
| Webhooks with a valid signature    | 60 per minute and project                                             |
| Webhooks with an invalid signature | 30 per minute and IP                                                  |
| Webhooks at once                   | 20, of 5 MB at most and with 10 seconds to arrive in full             |
| Body of other requests             | 64 KB (256 KB when importing a `.env`)                                |
| Backup uploaded to import          | 1024 MB (`IMPORT_MAX_MB`), written to disk as it arrives              |
| Live logs open                     | 20 of deploys, 20 of apps, 20 of databases and 10 of other containers |

Per-minute counters are in memory: they reset when the API restarts. The rest of the API has no request limit.

**Validation.** All endpoints validate with Zod (`packages/shared`), and the most delicate rules are repeated as `CHECK`
in PostgreSQL. Backup files are named with a uuid, never with user text.

**Errors.** An unexpected API failure answers an internal server error, without details. When PostgreSQL fails, what the
worker stores and shows in the dashboard gives the cause, without the query or its parameters. In the API and worker
container logs, however, an unexpected error may carry the full query with its parameters; secrets go there encrypted or
hashed.

## GitHub webhooks

`apps/api/src/routes/webhooks.ts`. Tests: `webhooks.test.ts`, `webhook-unit.test.ts` and `webhook-bodies.test.ts`.

| Risk                             | Measure                                                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forged delivery                  | HMAC-SHA256 over the received bytes, with one secret per project and constant-time comparison                                                        |
| Finding out which projects exist | Invalid signature, missing project and project without webhook give the same answer and do the same work                                             |
| Replaying a captured delivery    | Each delivery is processed once, by its id. That id is not signed, so a copy with another one only manages to redeploy what is already on the branch |
| Deploying old code               | The branch's latest commit is always built, never the one the message says                                                                           |
| Message from another repository  | Repository and branch must match the project's                                                                                                       |
| Using up someone else's limit    | Invalid signatures count per IP, and never block a valid delivery                                                                                    |
| Filling memory before signing    | 20 deliveries at once and 10 seconds to receive each. With the quota full, the oldest incomplete one is cut                                          |

The signature cannot be checked until the whole message has arrived. So the per-IP limit is applied **after** receiving
it and computing the signature: it reduces noise, but saves no bandwidth or CPU against a flood. Launchpad does not
protect against a denial-of-service attack.

## Secrets

**Encryption.** Project secrets are stored with AES-256-GCM (`packages/shared/src/crypto.ts`): variables, GitHub tokens,
webhook secrets and managed database passwords. The encryption includes which project and field each value belongs to. If
someone copies one to another project inside the database, or turns a secret into a build variable, decryption fails and
nothing is deployed.

**`MASTER_KEY`.** It is 32 bytes in base64. The API and the worker have it, because the worker is who puts variables into
containers. Keep it off the server: if it is lost, encrypted secrets cannot be recovered. The key is in the server's
`.env`, so encryption does not protect against whoever can read that file.

**Environment variables:**

- **Runtime** ones only reach the app's container. The API never returns their value: to edit one you have to type it
  again. Whoever has access to Docker on the server can see them with `docker inspect`.
- **Build** ones are public: they stay in the image and, on a website, in the code the browser downloads. The dashboard
  warns if one looks like a secret.
- If any cannot be decrypted, the deploy fails before cloning and the running version stays.

**Private repository token.** A _fine-grained_ one for a single repository, with `Contents: Read-only`, is recommended. It
is passed to git through environment variables and only for `https://github.com/`: never in the URL, the arguments or a
file. `git-auth.test.ts` checks this with real git, and also that it is not forwarded when following a redirect to
another server.

**Values are hidden in logs, with exceptions.** The worker replaces secrets with `[oculto:NAME]` (_oculto_ means hidden)
in the logs of deploys, apps, their databases and the release command, before storing them. It is a safety net, not a
guarantee:

- Values shorter than 6 characters are not hidden.
- A transformed value (in base64, split over several lines…) is not detected.
- Logs of containers foreign to Launchpad come out as they are, which is why they have to be enabled one by one.
- `docker logs` on the server shows what the app writes, hiding nothing.

If variables cannot be decrypted, the app's logs are not shown.

### Rotating the `MASTER_KEY`

The steps are in [configuration.md](configuration.md#changing-the-master_key). During the change two keys coexist: the new
one (`MASTER_KEY`) encrypts and decrypts, and the previous one (`MASTER_KEY_PREVIOUS`) only decrypts.

`rotate-keys` re-encrypts all secrets in a single transaction, and can be run again. If one cannot be decrypted with
either key, nothing changes and it says which one, without showing its value. A test (`env-vars.test.ts`) walks the
schema and fails if there is an encrypted column the script does not rotate.

**The backups you already have are still encrypted with the old key.** Keep it as long as you keep them.

**If the key leaked together with a copy of the database, rotating it is not enough:** that copy can be decrypted with the
old key. You have to change the secrets themselves at their source.

## Caddy and the certificate

- The **Admin API** listens only on Caddy's IP on the control network (`10.201.0.2:2019`), and Caddy does not start if it
  is configured on all interfaces. It has no password: the network protects it, with the exception of the API and the
  dashboard, which are on it.
- The worker's code only writes routes with its own identifiers and never replaces the whole configuration.
- An unknown domain gives 404. There are no on-demand certificates: a single one is used, `*.example.com`.
- The **Cloudflare token** must have only the `Zone → DNS → Edit` permission, limited to your zone. Even so, whoever has
  it can change all the domain's DNS. Only Caddy receives it, and it is not written to any of its configuration files.
- **If the token expires or is revoked, the certificate cannot be renewed.** When it runs out, the dashboard and every
  app stop serving valid HTTPS, and Launchpad does not warn you.

## Managed databases

`apps/worker/src/managed-db.ts`, `db-backup.ts` and `db-recovery.ts`.

- **Container:** no root, no capabilities, read-only root filesystem, no published ports and with limits. There are two
  images, pinned by digest.
- **Network:** internal and dedicated. Only the database and its project's app are on it; no Internet egress. The tests
  in `isolation.test.ts` check that another app cannot reach it.
- **App user:** not a superuser, so it cannot run programs in the PostgreSQL container. The superuser password is random
  and not stored: the worker administers through the local socket.
- **App password:** generated when the database is created, stored encrypted and shown masked by the dashboard. It is in
  the app container's variables, with what was said above about `docker inspect`.
- **Importing a backup:** loaded with the app user and in a single transaction. Only the `pg_dump -Fc` format is
  accepted; plain-text SQL is rejected.
- **Backups:** they are **on the same disk and unencrypted**. They contain all the app's data: treat them as such when
  you download them. Every download is recorded.

How they are made, restored and taken off the server is in [backups.md](backups.md).

## Server page, external routes and alerts

- **Server.** Shows all containers on the machine, including those that are not Launchpad's, and is read-only. The worker
  copies what is allowed field by field (`toServiceInfo` in `apps/worker/src/services.ts`): variables, commands, server
  paths and network IPs never come out. Logs of a foreign container are enabled one by one, with a warning, and the
  activation is recorded.
- **External routes.** They publish a server service that Launchpad does not deploy, over a dedicated network with no
  egress. The target cannot be an IP or a Launchpad component, and the worker checks it again when applying the route.
  Launchpad adds no authentication: what you publish is open to the Internet.
- **Alerts.** Only Discord webhook addresses are accepted, so the worker makes no requests to other sites. Messages go
  through the same redactor as logs, with its same exceptions, and cannot mention anyone.

## Known and accepted vulnerability

A scan of the worker image reports a high-severity vulnerability:
[CVE-2026-92543](https://github.com/advisories/GHSA-7cfq-22r6-qp73), in `github.com/docker/docker` 28.5.2, a library that
`docker-buildx` 0.39.1 carries inside. A crafted DNS response can make Docker treat an image registry as "insecure" and
download without checking its certificate.

- **It has no fixed version** in that library. The bug was fixed in Docker Engine 29.8.2, which is published under another
  module name.
- **The code with the bug is not in the image.** From that library, `docker-buildx` only includes a package that makes up
  names, `pkg/namesgenerator`. It is the only thing this command shows:

  ```bash
  docker run --rm golang:1.27-alpine sh -c 'mkdir /m && cd /m && go mod init m && go get github.com/docker/buildx/cmd/buildx@v0.39.1 &&
    go list -deps github.com/docker/buildx/cmd/buildx' 2>/dev/null | grep '^github.com/docker/docker/'
  ```

- **Mitigation:** the server's Docker is who downloads images. Use version 29.8.2 or later, don't configure insecure
  registries and don't silence the warning.
- **It has to be reviewed on every Launchpad version** and every time `BUILDX_VERSION` changes in
  `apps/worker/Dockerfile`: run the command with the new version. If any other package shows up, it stops being accepted
  until analyzed. If none does, this section is removed.

Accepted on 22 December 2026 for 1.0.0.

## What it does not protect

- **A Docker or kernel bug.** Containers are not virtual machines. `userns-remap` is not used: root inside a container is
  root outside. Apps are not root; the worker is, and the official PostgreSQL and Redis images are used as they are.
- **A malicious repository.** A build can reach server services, and an app has access to the Internet and the local
  network.
- **Someone stealing the administrator's session or password.** With them anything can be deployed. There is no second
  factor.
- **Password guessing from many addresses.** The sign-in limit is per IP and the account is not locked. What makes it
  unfeasible is a long password: the minimum is 12 characters.
- **Vulnerable packages.** App images are not scanned. Base images are pinned by tag, not digest, except the managed
  database ones. Launchpad's apply Alpine patches when built, but Docker may reuse that layer: to always redo it, build
  with `--pull --no-cache`.
- **Losing the server.** There are no automatic backups off it.
- **A flood of traffic.** The limits slow down small abuses, not a denial-of-service attack.
- **Your apps.** Launchpad adds no headers, authentication or request filter to them.
- **A server shared with other people.** Whoever is in the `docker` group or can read `.env` controls everything.

## How to check it

```bash
pnpm test                                                                  # needs Docker, PostgreSQL and Redis
pnpm --filter @launchpad/worker exec vitest run test/isolation.test.ts     # isolation, from inside an app
pnpm test:instalacion                                                      # full end-to-end installation
sudo sh infra/host/isolation-check.sh                                      # on the server: rules and isolation
```

CI runs the first three on Linux, on x64 and ARM64. The tests use real Docker, PostgreSQL, Redis and Caddy. How to set up
the environment is in [development.md](development.md).
