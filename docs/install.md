# Installing Launchpad

When you finish you will have the dashboard at `https://launchpad.example.com`, an app published at
`https://test.example.com` and, if you like, a deploy on every `git push`.

Just want to see it working? Jump to the [local try-out without a domain](#local-try-out-without-a-domain).

> **Who it is for.** For a single person deploying **their own repositories**. Launchpad runs the code of those repos on
> your server with Docker's isolation, which is not that of a virtual machine. Don't deploy third-party code or give
> other people access. More in [Security](security.md) and in the
> [known limitations](../README.md#known-limitations).

In the examples, `example.com` is your domain and `10.0.0.10` your server's public IP.

> **About the language.** English arrived after version 1.0.0: in 1.0.0 the dashboard and the messages are only in
> Spanish. The messages quoted here are those of later versions.

## 1. Requirements

| What            | Detail                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server          | Linux `x86_64` or `arm64`, with SSH access. Docker Desktop (Windows, macOS) is not suitable for production.                                                               |
| Memory and disk | A guideline, not measured: 2 GB of RAM (4 GB better) and 20 GB of free disk. Below this table is where it comes from.                                                     |
| Docker          | Docker Engine **28 or later**, with Compose **2.33.1 or later** and Buildx. [How to install it](https://docs.docker.com/engine/install/).                                 |
| User            | With `sudo` and in the `docker` group ([how](https://docs.docker.com/engine/install/linux-postinstall/)).                                                                 |
| Domain          | With its DNS zone on **Cloudflare** (the free plan works). It is the only provider included: the certificate for all subdomains is requested through DNS.                 |
| Ports           | In your provider's firewall, **443 (TCP)** and your SSH open. 80 is not used. Launchpad publishes nothing else: don't open 2019, 4000, 5432 or 6379.                      |
| Free networks   | `10.201.0.0/24` (Launchpad), `10.202.0.0/16` (apps), `10.203.0.0/16` (databases) and `10.204.0.0/16` (external routes). They cannot overlap other networks on the server. |
| One per server  | Container, network and volume names are fixed: two Launchpads do not fit on the same machine. It can live alongside other services, if they leave port 443 free.          |

**Memory and disk.** Launchpad at rest uses about 250 MB of RAM. Each app can use up to 512 MB (configurable), as can each
database. Builds are what demand the most and have no cap. On disk, its images take 1.2 GB and its build cache about
5 GB; add your apps' images and their database backups.

Check it on the server:

```bash
docker version --format '{{.Server.Version}}'    # 28 or later
docker compose version --short                   # 2.33.1 or later
docker buildx version                            # answers with a version
sudo ss -ltnH 'sport = :443'                     # prints nothing: the port is free
command -v git curl openssl                      # three paths; install any that is missing
```

And that no existing network clashes with those in the table:

```bash
docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
ip -4 route
```

Port or networks taken? They can be changed: see [Configuration](configuration.md).

## 2. DNS and Cloudflare token

**Records.** In your domain's zone, create two records with the proxy off (_DNS only_, grey cloud):

| Type | Name        | Content     | Proxy    |
| ---- | ----------- | ----------- | -------- |
| A    | `launchpad` | `10.0.0.10` | DNS only |
| A    | `*`         | `10.0.0.10` | DNS only |

- Records you already have (`www`, `blog`…) take precedence over the wildcard and don't change.
- Don't create `AAAA` records: Launchpad only listens on IPv4.
- With the proxy on (orange cloud), visitors get Cloudflare's certificate and not your server's. It is not tested.

Check:

```bash
nslookup launchpad.example.com 1.1.1.1
nslookup anything.example.com 1.1.1.1
```

You should see your server's IP in both answers.

**Token.** In Cloudflare, open [API Tokens](https://dash.cloudflare.com/profile/api-tokens) → _Create Token_ → _Edit
zone DNS_ template, and under _Zone Resources_ choose **only your zone**. Copy it now: it is not shown again.

> **Watch the expiry.** The same token is used every time the certificate is renewed. If it expires, the dashboard and
> every app will end up without HTTPS, and nothing warns you beforehand. Don't give it a date, or set a reminder to
> change it.

## 3. Download and configure

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
install -m 600 .env.production.example .env
```

Git warns about a "detached HEAD": that is normal when downloading a specific version.

`lp` is a shortcut all these guides use. It only lasts for the session: if you open another terminal, repeat the
`cd /opt/launchpad` and the `alias`.

Generate two secrets. Each command prints one:

```bash
openssl rand -hex 24       # for POSTGRES_PASSWORD
openssl rand -base64 32    # for MASTER_KEY
```

> **Keep the `MASTER_KEY` off the server**, in your password manager. It encrypts your apps' variables, GitHub tokens,
> webhook secrets and database passwords. Without it none of that can be recovered, not even with a backup.

Fill in the six values with `nano .env`:

| Variable               | What to enter                                                               |
| ---------------------- | --------------------------------------------------------------------------- |
| `LP_BASE_DOMAIN`       | Your domain, without `https://` or `www`.                                   |
| `LP_TLS_MODE`          | Leave `staging`: a test certificate first.                                  |
| `LP_ACME_EMAIL`        | Your email, for the Let's Encrypt account.                                  |
| `CLOUDFLARE_API_TOKEN` | The token from step 2.                                                      |
| `POSTGRES_PASSWORD`    | The first secret. Letters and numbers only: the password goes inside a URL. |
| `MASTER_KEY`           | The second secret, complete (ends in `=`).                                  |

Check the file without showing its values:

```bash
ls -l .env                                     # -rw------- : only your user can read it
grep -cE '^[A-Z_]+=.*(<|example\.com)' .env    # 0 : no placeholder left
```

Don't show `.env` on screen or paste it anywhere. Careful: `docker compose config` also prints its values.

Everything else is optional and is in [Configuration](configuration.md).

## 4. Build and start

**Build the images.** The first time takes several minutes:

```bash
lp build
```

If the server has little memory, build them one at a time:
`for s in caddy api worker web; do lp build "$s"; done`.

Check: `docker image ls --filter reference='launchpad-*'` shows `launchpad-caddy`, `launchpad-api`, `launchpad-worker`
and `launchpad-web`, tagged `prod`.

**Prepare the database:**

```bash
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
```

You should see `Migrations applied`.

**Create your user.** It asks for a name and a password of 12 characters or more, not shown as you type:

```bash
lp run --rm api node dist/scripts/create-admin.mjs
```

You should see a message saying the administrator was created.

<details>
<summary>If it does not let you type the password (no interactive terminal)</summary>

Pass it in a variable, without leaving it in the history:

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD    # type it and press Enter
lp run --rm -e ADMIN_USERNAME=admin -e ADMIN_PASSWORD api node dist/scripts/create-admin.mjs
unset ADMIN_PASSWORD
```

</details>

**Start everything:**

```bash
lp up -d --wait
lp ps
```

You should see six containers running: `postgres`, `redis`, `caddy`, `web`, `api` and `worker`. All show as `healthy`
except the `worker`, which has no health check of its own.

## 5. Check the test certificate

Let's Encrypt limits real certificates (five identical ones per week). That is why you start with a test one: if
something fails, you don't use any up.

Watch Caddy, Launchpad's web server, request it (`Ctrl+C` to exit):

```bash
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
```

Wait until you see `certificate obtained successfully`. It can take several minutes, as long as Cloudflare takes to
publish the verification record. If it never arrives, see
[The certificate is not issued](troubleshooting.md#the-certificate-is-not-issued).

Then, on the server itself:

```bash
echo | openssl s_client -connect 127.0.0.1:443 -servername launchpad.example.com 2>/dev/null \
  | openssl x509 -noout -subject -issuer
curl -sk --resolve launchpad.example.com:443:127.0.0.1 https://launchpad.example.com/api/health
```

You should see `*.example.com`, an issuer with `(STAGING)` and `{"status":"ok"}`.

## 6. Firewall

These rules stop a deployed app from reaching your own server's services. Set them **before** deploying anything.

```bash
sudo sh infra/host/launchpad-iptables.sh add
sudo sh infra/host/launchpad-iptables.sh status
```

You should see five rules, or six if the port had to be opened. A message saying `INPUT rejects nothing (…): no need to
open 443` is normal.

**Make them survive a restart.** The rules are lost when the server restarts. This service sets them again after Docker
starts:

```bash
sudo install -m 750 -o root -g root infra/host/launchpad-iptables.sh /usr/local/sbin/launchpad-iptables.sh
sudo tee /etc/systemd/system/launchpad-iptables.service >/dev/null <<'EOF'
[Unit]
Description=Launchpad iptables rules
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
Environment=LP_PORT=443
ExecStart=/usr/local/sbin/launchpad-iptables.sh add

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now launchpad-iptables.service
systemctl is-active launchpad-iptables.service    # active
```

**Check the isolation for real**, from a container like an app's. It creates test containers and networks and deletes
them at the end; it changes no rule:

```bash
sudo sh infra/host/isolation-check.sh
```

You should see `0 failed` at the end. `INFO` lines are notices: read them, but they are not errors.

### What each rule does

`lp-+` is every app network, `ld-+` those of their databases and `docker0` the one builds use.

| Chain         | Rule                                                      | What for                                                                                   |
| ------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `INPUT`       | `-i lp-+ -j DROP`                                         | Apps cannot reach the server's services (SSH, Docker…).                                    |
| `INPUT`       | `-i ld-+ -j DROP`                                         | Nor through their database network.                                                        |
| `DOCKER-USER` | `-i lp-+ -d 169.254.0.0/16 -j DROP`                       | Apps cannot reach cloud metadata, which can hand out server credentials.                   |
| `DOCKER-USER` | `-i lp-+ -d 10.201.0.0/24 -j DROP`                        | Apps cannot reach Launchpad's internal network, where Caddy has its admin API.             |
| `DOCKER-USER` | `-i docker0 -d 169.254.169.254 -p tcp --dport 80 -j DROP` | Builds cannot reach cloud metadata. It affects any container on the default network.       |
| `DOCKER-USER` | `-i lp-+ -m conntrack --ctstate DNAT -j DROP`             | **Optional** (`LP_BLOCK_DNAT=1`). Apps cannot reach ports published by other containers.   |
| `INPUT`       | `-p tcp --dport 443 -j ACCEPT`                            | Only added if `INPUT` ends up rejecting traffic, as in the images of some cloud providers. |

They don't change the traffic of your other containers or your SSH. The script is idempotent (you can run it again) and
`remove` takes out only its own rules.

- **Enable the optional one?** Yes, if there are other containers on the server with published ports (a database, a
  dashboard) and your apps don't need to talk to them. Use `sudo LP_BLOCK_DNAT=1 sh infra/host/launchpad-iptables.sh add`
  and add `Environment=LP_BLOCK_DNAT=1` to the service.
- **Using another port?** Set `LP_PORT` in every command, also in `remove`:
  `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh add`.

### What they don't cover

- **The seconds during startup.** The rules are set after Docker: when the server restarts, apps may be running for a
  moment without them.
- **Nobody warns you if they are missing.** Neither the dashboard nor the worker looks. After restarting or updating
  Docker, or touching another firewall, run `status`; if any is missing,
  `sudo systemctl restart launchpad-iptables.service`.
- **Ports published by other containers.** Without the optional rule, an app can reach, for example, someone else's
  Postgres published on `0.0.0.0:5432`. Publish them on `127.0.0.1` or enable the rule.
- **Calls from one app to another through its public domain: don't count on them.** If the public IP is on the server's
  own interface, as on many VPSes, the `10.201.0.0/24` rule already cuts them, with or without the optional one. If your
  provider translates the public IP to a private one, the packet goes out and comes back from outside, and is not cut.
  This comes from analyzing the rules, not from a test of both cases.
- **The server's private network.** Apps can reach other machines on that network.
- **IPv6.** App networks are IPv4 only. If you enable IPv6 in Docker, these rules don't cover it.
- **`firewalld` (Fedora, RHEL and derivatives).** Untested. Reloading it may lose the rules: check `status`.
- **Docker's `nftables` mode.** It is optional and experimental since Docker 29. It has no `DOCKER-USER` chain, so the
  script stops saying the chain is missing. Use the default mode, `iptables`.

## 7. Switch to the real certificate

```bash
sed -i 's/^LP_TLS_MODE=.*/LP_TLS_MODE=production/' .env
lp up -d caddy
docker logs -f launchpad-caddy 2>&1 | grep -Ei 'obtain|certificate|error'
```

Wait for `certificate obtained successfully` again. Then, **from your computer**:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://launchpad.example.com/api/health
```

You should see `200`. Open `https://launchpad.example.com`: the sign-in screen appears, with no browser warnings. Sign in
with your user.

Works on the server but not from outside? It is almost always the provider's firewall:
[The dashboard does not open from outside](troubleshooting.md#the-dashboard-does-not-open-from-outside).

## 8. First deploy

To check the installation, publish a sample site from GitHub. In the dashboard, **New project**:

| Field             | Value                                    |
| ----------------- | ---------------------------------------- |
| Name              | `test`                                   |
| GitHub repository | `https://github.com/octocat/Spoon-Knife` |
| Branch            | `main`                                   |
| Subdomain         | `test`                                   |

Leave the rest as it is.

1. Open the project and press **Deploy**. You will see the log live.
2. Wait for the message saying the deploy completed and `test.example.com` serves the new version.
3. Open `https://test.example.com`. **You now have a published app.**

A subdomain without a project answers 404 with "There is no application published at this address."

**Now yours.** With a `Dockerfile` at the root, Launchpad uses it. Without one, it recognizes Node projects and static
sites. Two things worth knowing first:

- The app has to listen on the port it receives in the `PORT` variable.
- Your own `Dockerfile` must end with an unprivileged user (`USER node`, `USER 1000`…). As `root` it is not published.

The rest (private repos, variables, databases…) is in the [usage guide](usage.md).

## 9. Deploy on every `git push`

In a project with a repo **of yours**:

1. In the dashboard, under _GitHub webhook_, press the button to generate the secret. Copy the _Payload URL_ and the
   secret, which is only shown that time.
2. On GitHub, in the repo: _Settings → Webhooks → Add webhook_. Paste the URL and the secret, choose _Content type_
   `application/json` and keep _Just the push event_.
3. GitHub sends a `ping`. In _Recent Deliveries_ you should see a `200` response, and the dashboard shows it as verified.
4. Push to the project's branch: now the response is `202` and a new deploy appears in the history.

Answers 401? See [The webhook answers 401](troubleshooting.md#the-webhook-answers-401).

## 10. Discord alerts (optional)

They warn about failed deploys, apps and databases that are down, repeated restarts and failing backups.

1. In Discord: _Server settings → Integrations → Webhooks → New webhook_ → copy the URL.
2. In `.env`, remove the `#` from `DISCORD_WEBHOOK_URL=` and put that URL. It is a secret: whoever has it can write in
   your channel.
3. Apply the change: `lp up -d --no-deps worker`.
4. In the dashboard, **Alerts** → send a test alert. You should see the message in Discord.

## 11. Before calling it done

- [ ] The `MASTER_KEY` is in your password manager, off the server.
- [ ] You have a [copy off the server](backups.md#external-copy). Automatic database backups stay on the same disk.
- [ ] `systemctl is-enabled launchpad-iptables.service` answers `enabled`.
- [ ] If the Cloudflare token expires, you have a reminder.

When a new version comes out: [Updating](update.md).

## Local try-out without a domain

The whole of Launchpad on a Linux machine with Docker, over HTTP and reachable **only from that machine**. No domain,
Cloudflare or firewall needed. Port 80 has to be free. It is not tested with Docker Desktop.

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone --branch v1.0.0 https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
```

Create `.env` with exactly this content (the two secrets are generated on their own):

```bash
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
```

`LP_HTTPS_BIND=127.0.0.1` is what closes it to your machine: don't remove it, because the password travels unencrypted.

Build, prepare the database, create your user and start:

```bash
lp build
lp up -d --wait postgres redis
lp run --rm api node db/dist/migrate.mjs
lp run --rm api node dist/scripts/create-admin.mjs    # asks for user and password
lp up -d --wait
curl -s -H 'Host: launchpad.localhost' http://127.0.0.1/api/health
```

You should see `{"status":"ok"}`. Open `http://launchpad.localhost` and follow [step 8](#8-first-deploy): the app will be
at `http://test.localhost`. Use Chrome, Edge or Firefox, which send `*.localhost` to your own machine.

Webhooks don't work this way, because GitHub cannot reach your machine. To remove it all, [Uninstall](#uninstall).

## Uninstall

> **It also deletes all the apps, their databases and their backups.** There is no way back. If you want to keep
> anything, make an [external copy](backups.md#external-copy) first and take it off the server.

With `.env` in place, because Compose needs it. If you downloaded it to another folder, use that instead of
`/opt/launchpad`, in the last command too:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
```

```bash
docker ps -aq --filter label=launchpad.managed=true | xargs -r docker rm -f -v
lp down -v
docker volume ls -q --filter label=launchpad.managed=true | xargs -r docker volume rm
docker network ls -q --filter label=launchpad.managed=true | xargs -r docker network rm
docker images -q --filter label=launchpad.project | sort -u | xargs -r docker rmi -f
docker rmi launchpad-caddy:prod launchpad-api:prod launchpad-worker:prod launchpad-web:prod
sudo sh infra/host/launchpad-iptables.sh remove
sudo systemctl disable --now launchpad-iptables.service        # if you installed it
sudo rm -rf /etc/systemd/system/launchpad-iptables.service /usr/local/sbin/launchpad-iptables.sh /var/lib/launchpad /opt/launchpad
```

- With a port other than 443: `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh remove`.
- If another service of yours is connected to a `launchpad-ext-…` network ([external routes](usage.md#external-routes)),
  disconnect it first: Docker does not delete a network in use.
- If you ever updated, the previous version's images remain:
  `docker image ls -q --filter reference='launchpad-*:previous' | xargs -r docker rmi` (older guides called the tag
  `anterior`).
- The build cache is shared by the whole server. To empty it: `docker builder prune`.

Check: `docker ps -a` and `docker volume ls` no longer show anything starting with `launchpad` or `lp-`.

Outside the server there remain to delete the two DNS records, the Cloudflare token, the GitHub webhooks and tokens and
the Discord webhook.

## What has been verified

With version 1.0.0, on 22 December 2026, on a clean, isolated Docker (`docker:29-dind`, x86_64) and in local mode (HTTP).
The commands are those of these guides, run as written.

| What                                                                                                            | Result                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install from scratch                                                                                            | OK. Building the four images and starting took about 4 minutes on an x86_64 PC.                                                                   |
| Firewall and isolation                                                                                          | OK: 22 checks, 0 failures. Repeating `add` does not duplicate rules, and `remove` takes them all out.                                             |
| Deploy                                                                                                          | OK: a static site, a Node app with a database and a multi-stage Dockerfile with a migration.                                                      |
| GitHub push, new version and rollback                                                                           | OK, with simulated GitHub deliveries.                                                                                                             |
| The worker dies in the middle of a deploy, a backup or a restore                                                | OK: no data is lost and nothing stays locked.                                                                                                     |
| Restart the server                                                                                              | OK: the dashboard and the apps come back on their own in about 20 seconds. The firewall rules do not: that is what their service is for (step 6). |
| [Update](update.md) from the previous version, go back and update again                                         | OK. While updating, the apps were unresponsive for 2 seconds.                                                                                     |
| [External copy](backups.md#external-copy) and [recovery](backups.md#recover-on-a-new-server) on an empty server | OK: the session, projects, variables, apps and a database of 200,000 rows come back.                                                              |
| [Change the `MASTER_KEY`](configuration.md#changing-the-master_key)                                             | OK.                                                                                                                                               |
| [Uninstall](#uninstall)                                                                                         | OK: nothing of Launchpad remains, and another service on the machine stays the same.                                                              |

**Not verified in that test**, because it needs a domain, credentials or a real server:

- The certificate and Cloudflare DNS (steps 2, 5 and 7), real GitHub deliveries and Discord alerts (steps 9 and 10). They
  work on the author's server with the previous version; on another one they have not been tested.
- The firewall's systemd service (step 6) and the external copy cron: the environment had neither systemd nor cron.
- ARM64 on a real server. Emulated (QEMU), the four images build, and the API, the dashboard, Caddy and the worker tools
  work. The author's server is ARM64 and runs the previous version.
