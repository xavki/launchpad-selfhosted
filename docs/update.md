# Updating Launchpad

Your apps keep running while you update, but there is a brief interruption. When Caddy, which receives every visit, is
replaced, apps answer 404 until the worker gives it its routes back: it does so on startup and repeats it every half
minute. Do it with no deploys or backups in progress.

Before you start, read in the [CHANGELOG](../CHANGELOG.md) what changes and whether the version needs any extra step.

## 1. Which version you have and which one is available

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
git describe --tags --always                # yours, e.g. v1.0.0
git fetch --tags && git tag --sort=-v:refname | head -5    # the latest published ones
```

## 2. Save what you have

If you don't have a recent [external copy](backups.md#external-copy), make one now. This also prepares the way back:

```bash
install -d -m 700 ~/launchpad-backups
lp exec -T postgres pg_dump -U launchpad -Fc launchpad > ~/launchpad-backups/before-update.dump
git rev-parse HEAD > ~/launchpad-backups/previous-version
for s in caddy api worker web; do docker tag launchpad-$s:prod launchpad-$s:previous; done
ls -l ~/launchpad-backups
```

You should see `before-update.dump` and `previous-version`, neither of them empty.

## 3. Update

Change `v1.0.0` to the version you are moving to:

```bash
git checkout v1.0.0 &&
  sudo sh infra/host/launchpad-iptables.sh add &&
  lp pull postgres redis && lp build --pull &&
  lp stop -t 120 worker &&
  lp run --rm api node db/dist/migrate.mjs &&
  lp up -d --wait && echo DONE
```

- **If it does not print `DONE` at the end, something failed** and what came after was not run. Do
  [step 5](#5-go-back-to-the-previous-version) before trying again. Until `lp stop`, your apps and the dashboard are
  as they were.
- `lp stop -t 120` waits up to two minutes for the deploy or backup in progress.
- The firewall step is repeated because a version may bring new rules. Running it again does no harm. With a port other
  than 443: `sudo LP_PORT=8443 sh infra/host/launchpad-iptables.sh add`.
- `lp pull` and `--pull` also bring the patches for Postgres, Redis and the base images.
- With little memory, build one at a time: `for s in caddy api worker web; do lp build --pull "$s"; done`.

If you installed the [firewall service](install.md#6-firewall), update its copy of the script too. Otherwise, the old
rules would come back when the server restarts:

```bash
sudo install -m 750 -o root -g root infra/host/launchpad-iptables.sh /usr/local/sbin/launchpad-iptables.sh
```

## 4. Check

```bash
git describe --tags
lp ps
sudo sh infra/host/isolation-check.sh
```

You should see the new version, all six containers running (`healthy`, except the `worker`) and zero failures at the end
of the last command. Sign in to the dashboard and open one of your apps.

Something wrong? `lp logs --tail 50 api worker caddy`, [troubleshooting](troubleshooting.md) and, if needed, the next
step.

Each update leaves old unnamed images behind. Remove them with `docker image prune`. **Don't add `-a`**: it would also
delete your apps' previous versions, which you can go back to from the dashboard.

## 5. Go back to the previous version

It uses the images you saved in step 2, so there is nothing to build:

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
docker image inspect launchpad-{caddy,api,worker,web}:previous > /dev/null &&
  git checkout "$(cat ~/launchpad-backups/previous-version)" &&
  for s in caddy api worker web; do docker tag launchpad-$s:previous launchpad-$s:prod; done &&
  lp stop worker && lp up -d --no-build --wait && echo DONE
```

The worker stays stopped until the end, and does not start on its own even if the server restarts: if it does not print
`DONE`, run it again.

**And the database?** Normally there is nothing to do. The 1.0.0 migration only adds two columns that earlier versions
ignore. If a future version requires restoring it, its CHANGELOG will say so; then, after the command above:

```bash
lp stop api worker
lp exec -T postgres pg_restore -U launchpad -d launchpad --clean --if-exists \
  < ~/launchpad-backups/before-update.dump
lp up -d --no-build
```

Whatever changed in Launchpad since the backup is lost: new projects, variables, history. Your apps' data is not in
there and is not touched.

## Moving to 1.0.0 from an earlier version

- **Firewall.** There is a new rule that blocks builds from reaching cloud metadata. Step 3 adds it.
- **`.env`.** Yours is still valid. Many lines are now unnecessary, because they are derived from the domain and the
  Postgres password ([which ones](configuration.md#derived-automatically)). You can leave them: if present, they win. If
  you remove them, wait until you have checked that everything works, because the previous version needs them to start.
- **Importing a database** now only accepts the `pg_dump -Fc` format, not `.sql` files
  ([how to convert one](usage.md#import-a-database)).
- **Static sites.** If the repo has a `.dockerignore`, deploy it again. The running version may also be publishing the
  `.git` folder, with its whole history.

## What does not update itself

- **Docker and the system.** They are yours. After updating Docker, check the rules:
  `sudo sh infra/host/launchpad-iptables.sh status`.
- **The Postgres major version.** Don't change `postgres:17-alpine` in the compose file: a Postgres 18 cannot open data
  from a 17.
- **Your apps' databases.** If the new Launchpad version brings a newer PostgreSQL 17, an **Upgrade** button appears on
  each one. It makes a backup first.
- **Apps.** For them to pick up up-to-date base images, deploy them again.
