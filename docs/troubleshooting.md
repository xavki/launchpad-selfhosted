# Troubleshooting

Look for the message you see, or go to its section: [startup](#startup) ·
[certificate and domain](#certificate-and-domain) · [dashboard access](#dashboard-access) ·
[a deploy fails](#a-deploy-fails) · [an app does not respond](#an-app-does-not-respond) · [webhooks](#webhooks) ·
[databases](#databases-and-backups) · [`MASTER_KEY`](#could-not-decrypt) · [full disk](#full-disk) ·
[after a restart](#after-restarting-the-server)

**First, always.** On the server:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
lp ps                               # are all six running?
lp logs --tail 50 api worker
docker logs --tail 50 launchpad-caddy
df -h /                             # any disk left?
```

If a deploy failed, the reason is at the end of its log, in the dashboard.

## Startup

| What you see                                          | What happens and how to fix it                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `permission denied … docker.sock`                     | Your user is not in the `docker` group. Add it ([how](https://docs.docker.com/engine/install/linux-postinstall/)) and sign in to the session again.                   |
| `missing in .env (see docs/install.md)`               | `LP_BASE_DOMAIN` or `POSTGRES_PASSWORD` is missing, or you are not in `/opt/launchpad`.                                                                               |
| An error mentioning `gw_priority`                     | Docker Compose is old: 2.33.1 or later is needed.                                                                                                                     |
| `address already in use`                              | Another program uses 443. See it with `sudo ss -ltnp 'sport = :443'`. Stop it, or [change the port or address](configuration.md#port-and-address-caddy).              |
| `Pool overlaps with other one on this address space`  | Another Docker network takes `10.201.0.0/24`. Find it with the commands in [Requirements](install.md#1-requirements) and delete it if unused (`docker network rm …`). |
| `Invalid environment configuration:` and a list       | Those `.env` variables have an invalid value. The message says which and why. Fix them and `lp up -d`.                                                                |
| `lp-caddy: …`                                         | The same, in Caddy: `invalid LP_BASE_DOMAIN` (lowercase and without `https://`), `invalid LP_ACME_EMAIL`, `CLOUDFLARE_API_TOKEN is missing`…                          |
| `password authentication failed for user "launchpad"` | You changed `POSTGRES_PASSWORD` after the first installation. Put the old one back, or [change it properly](configuration.md#required).                               |
| `relation "…" does not exist`                         | Migrations are missing: `lp run --rm api node db/dist/migrate.mjs` and then `lp up -d`.                                                                               |
| `Cannot connect to Caddy's Admin API`                 | The worker waits for Caddy and restarts until it answers. If it does not stop, the problem is in Caddy: look at its log.                                              |
| `lp build` stops with `Killed` or `exit code: 137`    | Out of memory. Build one at a time (`for s in caddy api worker web; do lp build "$s"; done`) or [add swap](#out-of-memory).                                           |

## Certificate and domain

### The certificate is not issued

```bash
docker logs launchpad-caddy 2>&1 | grep -Ei 'error|certificate' | tail -20
```

| The log says…                                     | What to do                                                                                                                                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timed out waiting for record to fully propagate` | Cloudflare is slow to publish the verification record. Caddy waits up to 10 minutes and retries on its own: give it time. If it repeats for hours, check the server reaches Cloudflare's DNS: `nslookup example.com 1.1.1.1`. |
| `expected 1 zone, got 0 for …`                    | The token cannot see your zone. When creating it, choose **your** domain under _Zone Resources_. Check `LP_BASE_DOMAIN` is spelled right too.                                                                                 |
| `got error status: HTTP …` (400, 401 or 403)      | The token is wrongly copied, expired or cannot edit DNS. Create another with the _Edit zone DNS_ template.                                                                                                                    |
| `rateLimited`                                     | You requested too many real certificates: Let's Encrypt gives five identical ones every 7 days. The message usually says when to retry. Meanwhile, test with `LP_TLS_MODE=staging`.                                           |
| `urn:ietf:params:acme:error:caa`                  | Your domain has a CAA record that does not authorize Let's Encrypt. Add `0 issue "letsencrypt.org"` and, if there is already an `issuewild` one, also `0 issuewild "letsencrypt.org"`.                                        |

After changing `.env`: `lp up -d caddy`. The token never appears in the logs.

**It says the certificate is not trusted.** If the issuer contains `(STAGING)`, you are still on the test one: do
[step 7 of the installation](install.md#7-switch-to-the-real-certificate).

**It expired and was not renewed.** It renews on its own about 30 days before, with the same token. If the token expired,
create another, put it in `.env` and `lp up -d caddy`.

### The dashboard does not open from outside

In this order:

1. **Did you type `https://`?** Port 80 is not used: `http://launchpad.example.com` neither answers nor redirects. And
   `example.com`, with nothing before it, is not Launchpad's.
2. **Does DNS point to your server?** From your computer, `nslookup launchpad.example.com 1.1.1.1` must give its IP. If
   it gives another, the record probably has Cloudflare's proxy on: set it to _DNS only_.
3. **Does it work inside the server?** You should see `{"status":"ok"}`:

   ```bash
   curl -sSk --resolve launchpad.example.com:443:127.0.0.1 https://launchpad.example.com/api/health
   ```

   If it prints `alert internal error`, there is [no certificate yet](#the-certificate-is-not-issued). With any other
   error, go back to [Startup](#startup). If you use `LP_HTTPS_BIND`, change `127.0.0.1` to that IP.

4. **Is 443 open?** If it works inside and hangs from outside, open it in your provider's firewall (_Security Group_,
   _Security List_, _Firewall_…): TCP 443, from any source.
5. **Is it listening where it should?** `docker port launchpad-caddy` shows the published IP and port.

## Dashboard access

| What you see                                      | What happens and how to fix it                                                                                                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Origin not allowed"                              | The address you open the dashboard with is not the configured one. It happens when changing port, or locally, if [the three addresses](configuration.md#port-and-address-caddy) are missing in `.env`. |
| "Request with a session but no verifiable origin" | A browser extension or proxy hides where the request comes from. Try a window without extensions.                                                                                                      |
| "Wrong username or password"                      | Forgot it? [Set another](usage.md#your-password) from the server.                                                                                                                                      |
| "Too many attempts. Try again in N seconds."      | Five attempts per minute. Wait.                                                                                                                                                                        |
| You sign in and the sign-in screen appears again  | The browser is not keeping the session because you are on `http://`. It only works with HTTPS or `*.localhost`.                                                                                        |
| "Launchpad is not responding (502)…"              | The API is stopped or restarting. If it does not clear within a minute: `lp ps` and `lp logs --tail 50 api`.                                                                                           |
| "Internal server error"                           | The detail is in `lp logs --tail 50 api`.                                                                                                                                                              |
| "The queue is not available…"                     | Redis is not responding: `lp ps` and `lp logs --tail 50 redis`. If it has just come back, it may take up to two minutes to accept jobs.                                                                |

## A deploy fails

If a version was running, it stays published. Read the end of the log, which includes the last thing your app printed:

| Message                                                         | What to do                                                                                                                                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Could not clone the repository. Does it exist, is it public…?" | Check the URL and the branch. If it is private, [save a token](usage.md#private-repos).                                                                                                   |
| "Could not clone the private repository…"                       | The token expired, does not include that repo or lacks _Contents: Read-only_.                                                                                                             |
| "Unrecognised project type…"                                    | There is no `Dockerfile`, `package.json` or `index.html` at the root. Add a `Dockerfile`.                                                                                                 |
| "package.json has no "start" script… or "build" script…"        | Add one of the two, or a `Dockerfile`.                                                                                                                                                    |
| "The image build failed (code N)"                               | The previous log lines say why. Try the same build on your computer.                                                                                                                      |
| … with `Killed` or `exit code: 137`                             | [Out of memory](#out-of-memory).                                                                                                                                                          |
| … with `no space left on device`                                | [Full disk](#full-disk).                                                                                                                                                                  |
| … with `toomanyrequests`                                        | Docker Hub limits image downloads per IP. Wait a few hours and deploy again.                                                                                                              |
| "Deploy time limit exceeded"                                    | Raise [`BUILD_TIMEOUT_MINUTES`](configuration.md#worker-deploys).                                                                                                                         |
| "The image runs as root…"                                       | Add an unprivileged user at the end of your `Dockerfile`: `USER node` in Node images, `USER 1000` in others. Files the app has to write must belong to it (`COPY --chown=node:node . .`). |
| "The Dockerfile has no stage "…""                               | The name under _Advanced_ matches none in your `Dockerfile`. The message lists the ones there are.                                                                                        |
| "The release command failed (code N)"                           | Your migration failed. Its output is just above.                                                                                                                                          |
| "The new version is not ready: …"                               | See the next table.                                                                                                                                                                       |
| "The project limits (…) exceed the server's caps…"              | Lower the project's or raise [`APP_MAX_CPUS` and `APP_MAX_MEMORY_MB`](configuration.md#worker-app-limits).                                                                                |
| "Subdomain "…" is not valid or is reserved"                     | Change it: it is Launchpad's or is in `RESERVED_SUBDOMAINS`.                                                                                                                              |
| "The worker stopped during…"                                    | Launchpad or the server restarted. Deploy again.                                                                                                                                          |
| "Internal worker error"                                         | The detail is in `lp logs --tail 100 worker`.                                                                                                                                             |

**It stays "Queued".** Deploys run one at a time: there may be another ahead. If not, the worker is stopped:
`lp logs --tail 50 worker`. If `docker ps` does not answer either, Docker has hung. `sudo systemctl restart docker` fixes
it, but restarts **all** containers on the server; afterwards, [check the firewall](#after-restarting-the-server).

### The new version is not ready

| Message                                              | What to do                                                                                                                                                                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "The app did not answer over HTTP within 60 s"       | Your app listens on another port or only on `localhost`. It has to use the one in the `PORT` variable and listen on `0.0.0.0`.                                                                                                                               |
| "The healthcheck did not pass within 60 s"           | Check, in this order: that the app listens on the `PORT` port; that the _Healthcheck path_ answers 2xx or 3xx without signing in; and that it does not take longer to start (if it does, raise [`HEALTH_TIMEOUT_SECONDS`](configuration.md#worker-deploys)). |
| The same, with a `HEALTHCHECK` in your `Dockerfile`  | The command has to exist inside the image: `curl`, for example, does not come in `alpine` ones.                                                                                                                                                              |
| "The container stopped while starting (exit code N)" | The app exits on its own. The log shows its last lines: usually a variable is missing or it cannot reach its database.                                                                                                                                       |
| "The container restarted N time(s) while starting"   | The same, in a loop. If the log shows no error, try [giving it more memory](usage.md#cpu-and-memory-limits).                                                                                                                                                 |

## An app does not respond

| What you see                                                  | What it means                                                                                                    |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **404**, "There is no application published at this address." | No project uses that subdomain, or its own has never been deployed. Check whether you changed it too.            |
| **503**, "Application stopped"                                | The project is stopped. Press **Start**.                                                                         |
| **502**, no text                                              | The address is right, but the app does not answer. Read on.                                                      |
| Any other error page                                          | It is your app's: **View live logs**, in its project.                                                            |
| The app of a project you already deleted                      | Wait for the deploy in progress to finish. If it stays: [remove the leftovers](#leftovers-of-a-deleted-project). |

Causes of a **502**, from most to least common:

- **The app crashed.** Under _Monitoring_ you will see the restarts and the last crash. If it says out of memory, raise the
  limit.
- **It only listens on `localhost`.** The deploy goes well and the site gives 502: the check is made from inside the
  container and visits come from outside. Make it listen on `0.0.0.0`.
- **It listens on a fixed port.** The project's _Internal port_ has to be that one. Change it and deploy.
- **It is deploying** with the _Recreate_ strategy: it comes back on its own when done.
- **Its container is missing**, for example after recovering a backup on another server. Press **Deploy**.

**An app cannot reach another app or a server service.** That is on purpose: they are isolated
([what each rule does](install.md#what-each-rule-does)). For a database, use a [managed one](usage.md#databases).

**WebSockets drop from time to time.** It happens whenever any app's route changes, for example on deploy. The client has
to reconnect.

### Leftovers of a deleted project

A project's cleanup waits for the deploy in progress to finish. If there is none and its app is still there after a few
minutes, PostgreSQL, Docker or Caddy were not responding. The worker log repeats it every so often: `resources of projects
that do not exist`. Finish it by hand:

1. Remove its address. The others come back on their own within seconds:

   ```bash
   lp restart caddy
   ```

2. Find which deleted projects still have containers. If none shows up, you are done:

   ```bash
   for id in $(docker ps -a --filter label=launchpad.managed=true --format '{{.Label "launchpad.project"}}' | sort -u); do
     lp exec -T postgres psql -U launchpad -d launchpad -Atc \
       "SELECT '$id' WHERE NOT EXISTS (SELECT FROM project WHERE id = '$id')"
   done
   ```

3. For each id that shows up. **If it had a database, its final backup may not have been made:** the second line makes it.

   ```bash
   ID=paste-the-id-here
   docker exec lp-db-$ID pg_dump -U app -Fc app > final.dump     # only if it had a database
   docker rm -f $(docker ps -aq --filter label=launchpad.project=$ID)
   ```

   The data also remains in the volume `lp-dbdata-` followed by the id. Delete it with `docker volume rm` when you no
   longer want it. Its two networks remain too, and do no harm.

## Webhooks

On GitHub, _Settings → Webhooks_ → your webhook → _Recent Deliveries_ shows each delivery and its response. In the
dashboard, _Latest deliveries_ says what was done with it.

### The webhook answers 401

`Invalid signature`: GitHub's secret is not the one Launchpad has.

1. Press **Rotate secret** (or **Generate secret**) in the dashboard and copy it: it is only shown once.
2. On GitHub, edit the webhook, paste the new secret and check the _Payload URL_ is the one the dashboard shows. If you
   deleted and recreated the project, it has changed.
3. In _Recent Deliveries_, press **Redeliver**. You should see `200` or `202`.

Do webhooks of **all** projects answer 401 at once? Then the [`MASTER_KEY`](#could-not-decrypt) has changed.

### Other responses

| GitHub shows…                  | What happens                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Cannot connect, or times out   | GitHub cannot reach your server: [The dashboard does not open from outside](#the-dashboard-does-not-open-from-outside). |
| A certificate (SSL) error      | You are still on the test certificate: [switch to the real one](install.md#7-switch-to-the-real-certificate).           |
| `415`                          | The _Content type_ has to be `application/json`.                                                                        |
| `429`                          | Too many deliveries in a minute. Wait and press **Redeliver**.                                                          |
| `503`                          | Launchpad was busy or restarting. Press **Redeliver**: it is handled as if new.                                         |
| `200`, but nothing is deployed | See _Latest deliveries_: another branch, a different repository, project stopped or automatic deploys paused.           |

## Databases and backups

| What you see                                                                       | What happens and how to fix it                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "This database lost its data on…"                                                  | Its Docker volume was deleted or you changed servers, and it was created again **empty**; or a restore failed and could not be undone. Under _Backups_, pick one and press **Restore**. Earlier daily backups are not removed until you do. |
| A message saying the database is not available or not ready                        | Another operation is in progress: wait. If the worker restarted halfway, it finishes or undoes it on its own when it comes back.                                                                                                            |
| A message saying it could not restore and will try to load the previous backup     | The load failed and has not been undone yet. Wait a few minutes: it ends with the earlier data, or with a notice saying which backup to restore.                                                                                            |
| "The project's database data is being replaced…"                                   | A restore or import is running. Deploy when it finishes.                                                                                                                                                                                    |
| "No space for the backup…" or "Not enough space on the server to import the dump…" | [Full disk](#full-disk).                                                                                                                                                                                                                    |
| "It is a plain SQL dump…" or "It does not look like a PostgreSQL dump."            | Only the `-Fc` format is imported: [how to convert it](usage.md#import-a-database).                                                                                                                                                         |
| "The dump is from PostgreSQL N…" or "The dump was generated by a pg_dump newer…"   | Only dumps made with `pg_dump` 17 or earlier are imported. If your database is 17, redo it with a `pg_dump` 17. If it is newer, it cannot be imported.                                                                                      |
| "The dump cannot be larger than N MB"                                              | Raise [`IMPORT_MAX_MB`](configuration.md#api).                                                                                                                                                                                              |
| "MASTER_KEY is missing from the API environment"                                   | Put `MASTER_KEY` in `.env` and `lp up -d api worker`.                                                                                                                                                                                       |
| The app cannot find `DATABASE_URL`                                                 | Press **Apply** under _Environment variables_, or deploy: the URL does not reach a running app on its own.                                                                                                                                  |
| The app says the server does not support SSL                                       | Remove SSL from its configuration: the connection does not leave the server.                                                                                                                                                                |

## Could not decrypt

The messages `Could not decrypt…` and `different MASTER_KEY…?` mean the `MASTER_KEY` in `.env` is not the one that
encrypted that data.

- **If you have the right one** (in your manager or in an [external copy](backups.md#external-copy)), put it in `.env` and
  `lp up -d api worker`. Everything works again.
- **If you lost it**, those secrets cannot be recovered. Set a new one and, in each project, type its variables again,
  replace the GitHub token, rotate the webhook secret and rotate the database password. Database data is not lost: it is
  not encrypted with it.

To change it on purpose, without losing anything: [Changing the MASTER_KEY](configuration.md#changing-the-master_key).

## Full disk

It shows in messages like `no space left on device` or "No space left on the server's disk". See what takes up space with
`df -h /` and `docker system df`, and free it in this order:

```bash
docker builder prune          # build cache: shared by the whole server; next builds will take longer
docker image prune            # unnamed images left by updates
```

> **Don't use `docker image prune -a` or `docker system prune -a`:** they delete your apps' previous versions, which you
> can go back to. And never `docker volume prune`: the data is there.

- In each project, delete manual backups you no longer need: they don't expire.
- So it does not happen again, set `BUILD_CACHE_MAX_AGE_HOURS=168` and, if needed, lower `IMAGES_KEEP_PER_PROJECT`
  ([cleanup](configuration.md#worker-cleanup)).

Afterwards, `lp up -d` and `lp ps`: all six containers must be running. Launchpad does not warn you as the disk fills up;
the _Server_ page shows it.

### Out of memory

Builds have no cap and are what needs most memory. If the server has little, add swap (here, 2 GB):

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h                       # the Swap line is no longer 0
```

## After restarting the server

Launchpad and the apps come back on their own; those you stopped stay stopped. Check the firewall rules came back too:

```bash
lp ps
sudo sh infra/host/launchpad-iptables.sh status      # five rules, or more
```

If they don't show up, `sudo systemctl restart launchpad-iptables.service`. If you did not install that service,
`sudo sh infra/host/launchpad-iptables.sh add` and [make it repeat on its own](install.md#6-firewall).

**`isolation-check.sh` does not end in `0 failed`.** Almost always rules are missing. Set them again with `add` and repeat.
If you use `firewalld` or Docker's `nftables` mode, read [What they don't cover](install.md#what-they-dont-cover).

## External routes and alerts

| What you see                                      | What to do                                                                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| ""…" is not connected to network launchpad-ext-…" | The network is missing in your service's compose file, or the container name is not that one (`docker ps`). [The steps](usage.md#external-routes). |
| ""…" also exists on another Caddy network…"       | The name matches another container. Give it its own alias on that network and use it as the target.                                                |
| "The subdomain is used by project …"              | Change one of the two.                                                                                                                             |
| An alert says it was not sent to Discord          | `DISCORD_WEBHOOK_URL` is missing, or Discord rejects it because you deleted the webhook. Set it and `lp up -d --no-deps worker`.                   |

## Asking for help

Open an [issue](https://github.com/xavki/launchpad-selfhosted/issues) with the version (`git describe --tags --always`),
Docker's (`docker version`), what you did and the exact message. **Review the logs before pasting them**: remove domains,
IPs and any data of yours. Never paste `.env`.

If you think it is a security flaw, don't publish it: follow [SECURITY.md](../SECURITY.md).
