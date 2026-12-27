# Backups and recovery

Launchpad only backs up your apps' databases, and keeps those backups **on the same disk**. If you lose the server, you
lose them too. To be able to recover everything you need an [external copy](#external-copy) made by you.

| What                                                     | Backed up automatically?     | What you have to do                                               |
| -------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------- |
| Your apps' managed databases                             | Yes, daily, on the same disk | Take them off the server with the [external copy](#external-copy) |
| Launchpad's database: user, projects, history, variables | No                           | Part of the [external copy](#external-copy)                       |
| `.env`, with the `MASTER_KEY`                            | No                           | Part of the external copy and, also, in your password manager     |
| App images and HTTPS certificate                         | Not needed                   | Nothing: they are built and requested again                       |
| Files an app writes inside its container                 | No: lost on every deploy     | Have the app store them in a database or elsewhere                |

> Without the `MASTER_KEY`, a backup is only partly useful: variables, GitHub tokens, webhook secrets and database
> passwords are encrypted with it.

## Automatic database backups

- **When.** Every day at 03:00, Madrid time (fixed). If the server was off at that time or the backup could not be made,
  it is made as soon as possible: it is checked every hour.
- **Where.** In the Docker volume `launchpad_lp-backups`. They are listed, downloaded and restored on each project's
  page, under _Backups_.
- **Space.** Twice the size of the database is needed. If there isn't, the backup fails, the dashboard says so and an
  alert fires.

| Type                                         | How long it is kept |
| -------------------------------------------- | ------------------- |
| Daily                                        | The last 7          |
| Manual (**Back up now**)                     | Until you delete it |
| Before restoring, importing or upgrading     | 7 days              |
| Final, when deleting a database or a project | 30 days             |

When each backup finishes it is checked that it can be read, but it is not actually restored. Try one from time to time:
download it, create a test project with a database and use **Import a dump**.

How to restore or import from the dashboard: [Databases](usage.md#databases).

## External copy

Make one regularly and always before touching the server. It interrupts nothing: apps keep running.

**1. Gather everything in one folder:**

```bash
cd /opt/launchpad
alias lp='docker compose -f docker-compose.prod.yml'
install -d -m 700 ~/launchpad-backups
D=~/launchpad-backups/$(date +%F); mkdir -p "$D/databases"
lp exec -T postgres pg_dump -U launchpad -Fc launchpad > "$D/launchpad.dump"
cp .env "$D/env"
git describe --tags --always > "$D/version"
docker run --rm -v launchpad_lp-backups:/b:ro -v "$D/databases":/o busybox:1.37 \
  sh -c "cp -r /b/. /o/ && chown -R $(id -u):$(id -g) /o"
ls -lR "$D"
```

You should see `env`, `version` and a `launchpad.dump` that is not empty. In `databases`, one `.dump` file for each backup
the dashboard shows (none, if your apps don't use managed databases).

**2. Encrypt it.** It contains all your secrets. It asks for a new password:

```bash
export GPG_TTY=$(tty)
tar czf - -C ~/launchpad-backups "$(date +%F)" \
  | gpg --symmetric --cipher-algo AES256 -o ~/launchpad-$(date +%F).tar.gz.gpg
```

> Keep that password in your manager, **off the server**. Without it you will not be able to open the copy.

**3. Check that it opens and is complete:**

```bash
gpg -d ~/launchpad-$(date +%F).tar.gz.gpg | tar tzf -
```

You should see the same files as in step 1.

**4. Take it off the server.** From your computer:

```bash
scp 'user@10.0.0.10:launchpad-*.tar.gz.gpg' .
```

**5. Delete the unencrypted folder**, on the server: `rm -r "$D"`.

### Scheduling it

An example so it runs on its own every night. Adapt it: you still have to tell it where to send the copy. The script is
tested; the cron line is not.

Save the encryption password in a file only your user can read (one line, and also in your manager):

```bash
install -m 600 /dev/null ~/.launchpad-backup-key
nano ~/.launchpad-backup-key
```

Create the script:

```bash
sudo tee /usr/local/bin/launchpad-backup >/dev/null <<'EOF'
#!/bin/bash
# Launchpad copy in a single encrypted file. Meant for cron: it asks nothing.
set -euo pipefail

DEST=~/launchpad-backups
install -d -m 700 "$DEST"
T=$(mktemp -d -p "$DEST")
trap 'rm -rf "$T"' EXIT
D="$T/$(date +%F)"
mkdir -p "$D/databases"

cd /opt/launchpad
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U launchpad -Fc launchpad > "$D/launchpad.dump"
cp .env "$D/env"
git describe --tags --always > "$D/version"
docker run --rm -v launchpad_lp-backups:/b:ro -v "$D/databases":/o busybox:1.37 \
  sh -c "cp -r /b/. /o/ && chown -R $(id -u):$(id -g) /o"
tar czf - -C "$T" "$(date +%F)" \
  | gpg --batch --yes --pinentry-mode loopback --passphrase-file ~/.launchpad-backup-key \
      --symmetric --cipher-algo AES256 -o "$T/copy.gpg"
# Only if everything went well: this way a half-made copy never gets the name of a good one.
mv "$T/copy.gpg" "$DEST/launchpad-$(date +%F).tar.gz.gpg"

# Delete those older than 14 days.
find "$DEST" -name 'launchpad-*.tar.gz.gpg' -mtime +14 -delete

# THIS IS MISSING: send it off the server (rsync, rclone, S3…). For example:
# rsync -a "$DEST"/*.gpg user@other-machine:launchpad-backups/
EOF
sudo chmod 755 /usr/local/bin/launchpad-backup
launchpad-backup && ls -l ~/launchpad-backups
```

You should see a `launchpad-….tar.gz.gpg` with today's date. Schedule it at a time after 03:00 Madrid time; cron uses the
server's time (`date` tells you):

```bash
(crontab -l 2>/dev/null; echo '30 4 * * * /usr/local/bin/launchpad-backup >>$HOME/launchpad-backups/backup.log 2>&1') | crontab -
```

Nothing warns you if it stops working: check from time to time that a new copy reaches its destination.

## Recover on a new server

You need the encrypted copy, its password and a server that meets the [requirements](install.md#1-requirements). If the
old server is still alive, shut it down first: with both running, data gets split between them.

**1. DNS.** In Cloudflare, change the two records (`launchpad` and `*`) to the new IP.
`nslookup launchpad.example.com 1.1.1.1` must answer with it.

**2. Bring the copy and open it.** From your computer, with your copy's date:

```bash
scp launchpad-2026-01-31.tar.gz.gpg user@10.0.0.10:
```

On the server:

```bash
install -d -m 700 ~/launchpad-backups
export GPG_TTY=$(tty)
gpg -d ~/launchpad-2026-01-31.tar.gz.gpg | tar xzf - -C ~/launchpad-backups
D=~/launchpad-backups/2026-01-31
ls "$D" "$D/databases"
```

You should see `launchpad.dump`, `env`, `version` and your apps' `.dump` files. **Stay in this same terminal**: the next
steps use `$D`. (Copies made with an older version of this guide call the folder `bases-de-datos`: use that name.)

**3. Download the same version and build it**, with the copy's `.env`:

```bash
sudo mkdir -p /opt/launchpad /var/lib/launchpad/diskprobe && sudo chown "$USER" /opt/launchpad
git clone https://github.com/xavki/launchpad-selfhosted.git /opt/launchpad
cd /opt/launchpad
git checkout "$(cat "$D/version")"
alias lp='docker compose -f docker-compose.prod.yml'
install -m 600 "$D/env" .env
lp build
```

If `.env` had an `LP_HTTPS_BIND` with an IP of the old server, change it now.

**4. Recover Launchpad's data.** Order matters: the copy first and the migrations after.

```bash
lp up -d --wait postgres redis
lp exec -T postgres pg_restore -U launchpad -d launchpad < "$D/launchpad.dump"   # before migrating
lp run --rm api node db/dist/migrate.mjs                                         # also creates the volumes
```

You should see `Migrations applied`. Check your projects are there:

```bash
lp exec -T postgres psql -U launchpad -d launchpad -Atc 'SELECT name FROM project'
```

**5. Put the database backups back**, before starting the rest:

```bash
docker run --rm -v launchpad_lp-backups:/b -v "$D/databases":/o:ro busybox:1.37 cp -r /o/. /b/
```

**6. Start and set up the firewall:**

```bash
lp up -d --wait
```

Repeat the [Firewall](install.md#6-firewall) step of the installation. The certificate is requested on its own; it may
take a few minutes ([how to check](install.md#5-check-the-test-certificate)).

**7. Recover each app.** Sign in at `https://launchpad.example.com` with your usual user. Your projects, their variables
and history are there, but apps answer 502: their images were not in the copy. In each project:

1. If it has a database, the dashboard warns that it was created again **empty**. Under _Backups_, choose the most recent
   one and press **Restore**.
2. Press **Deploy** and wait for it to finish.
3. Open the app and check it has its data.

**8. Wrap up.** Delete the unencrypted folder (`rm -r "$D"`) and schedule the external copy again.

**What does not come back:** whatever was written after the copy, and each app's previous versions (you will only be able
to go back to those you deploy from now on). GitHub webhooks stay valid: neither the address nor the secret changes.

### Moving without losing anything

If the old server works, the path is the same with a step before: on it, press **Stop** on each app, back up its database
(**Back up now**) and, when all have finished, make the [external copy](#external-copy). Anything written afterwards is
not carried over.

## What has been tested

With 1.0.0, the whole journey on a clean Docker, with the commands of this guide: make the copy with the script, delete
the server and recover it from the encrypted file, with its projects and a managed database
([detail](install.md#what-has-been-verified)). It has not been tested with several GB of data. Do a rehearsal on another
machine before you need it.
