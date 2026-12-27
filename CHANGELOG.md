# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[SemVer](https://semver.org/).

## [Unreleased]

### Added

- **English.** The dashboard, API messages, deploy logs and alerts are now in English by default, with Spanish
  available: a switch in the dashboard, and `LAUNCHPAD_LANG=es` in `.env` for the server.

## [1.0.0] - 2026-12-22

First numbered version. If you already had Launchpad installed, read [When updating](#when-updating) first.

### Added

- `.env.production.example`: 6 values are enough to install. The rest is derived from the domain.
- Managed databases report when their volume has been lost. The dashboard shows the date and offers to restore a
  backup. Before, they were recreated empty and the notice said nothing had been lost.
- The daily backup is made anyway if the worker was stopped at its time.
- The `MASTER_KEY` can be rotated with the production image ([how](docs/configuration.md#cambiar-la-master_key)).
- The dashboard shows the version in the footer.
- Health checks on Caddy, the API and the dashboard: `up -d --wait` waits for them to respond. The worker has none.
- Guides for [configuration](docs/configuration.md), [usage](docs/usage.md), [updating](docs/update.md),
  [backups](docs/backups.md), [troubleshooting](docs/troubleshooting.md) and [development](docs/development.md).
- A test that installs the whole platform and uses it (`pnpm test:instalacion`), also run by CI, and browser tests for
  the dashboard.

### Changed

- **Importing a database only accepts the `pg_dump -Fc` format.** Plain-text SQL (`.sql`) is rejected.
- Restoring or importing a database and deploying its project can no longer overlap. Whichever is requested second is
  rejected with a clear message, and a push arriving meanwhile waits.
- When stopping, the worker waits up to 2 minutes for the current job, unless PostgreSQL or Redis have already stopped.
- Platform container logs rotate (3 files of 10 MB). The API is capped at 768 MB of memory and the dashboard at 256 MB.
- The isolation check script is now `infra/host/isolation-check.sh`. If the optional rule is missing, it reports a
  warning instead of a failure.
- `docker-compose.prod.fallback-8443.yml` is gone. Use `LP_HTTPS_PORT` for another port.

### Fixed

- **A restore or import no longer leaves the database half done.** A backup is made first, and if something fails or the
  worker dies, it is loaded again. If even that is impossible, the dashboard says so and no backup is removed until you
  restore one. An interrupted operation no longer leaves the database locked.
- A brief outage of PostgreSQL, Docker or Caddy during a deploy no longer loses it or locks the project.
- If Caddy restarts during a build, routes come back within seconds. Before, they waited for the build to finish.
- A deploy cut off while the new version is starting raises an alert like any other failed deploy.
- Downloading and importing backups works with the production images.
- Caddy and the dashboard start even if the repository was cloned with restricted permissions (`umask 077`).
- Running out of disk during a backup gives a clear error and an alert, and does not take the worker down.
- An operation given up as failed because the queue did not respond can no longer run on its own later.
- A push that could not be queued can be redelivered from GitHub. Before, it was discarded as a duplicate.
- Deleting a project with the queue down, or with PostgreSQL, Docker or Caddy briefly unresponsive, no longer leaves
  its app published or skips its final backup.
- Dashboard: an expired session or a network drop no longer erases what you typed, errors appear next to their button,
  logs say why they were cut off and actions that interrupt service ask for confirmation.
- Dashboard: usable with the keyboard and on small screens, with enough contrast in light and dark modes.

### Security

- Only Caddy receives the Cloudflare token, and only the worker receives the Discord webhook.
- The dashboard has a content policy that forbids inline scripts and embedding it in another page.
- Signing out cuts any live logs still open.
- Webhooks have a cap on simultaneous deliveries and a time limit to receive them, also before checking the signature.
- The firewall stops a build from reaching cloud metadata. **It can still reach other services on the server.**
- The API and the dashboard no longer have any Linux capability, and the dashboard container is no longer root. **The
  worker is still root**, and its access to Docker is equivalent to root on the server.
- Images are built with Alpine patches. The API and worker images no longer ship `npm`. Caddy and the worker's
  `docker buildx` are compiled with fixed libraries that their published versions do not include yet.
- A static site without a `Dockerfile` whose repository has a `.dockerignore` no longer publishes the `.git` folder.
- The output of an app's health check goes through the secret redactor, with its usual exceptions.
- PostgreSQL errors stored or shown by the worker give the cause, without the query or its parameters.
- One high-severity warning remains in a third-party library, CVE-2026-92543. It has no fix and its code is not in the
  image: [why it is accepted](docs/security.md#vulnerabilidad-conocida-y-aceptada).

### When updating

The steps are in [docs/update.md](docs/update.md). What changes:

- **`.sql` files can no longer be imported.** When loading one, `psql` also obeys commands that launch programs, and
  accents could get corrupted. How to convert it is in the [usage guide](docs/usage.md#importar-una-base-de-datos).
- **The firewall script has a new rule.** If you installed it, copy it again and run it again.
- **If you have a static site without a `Dockerfile` and with a `.dockerignore`, deploy it again.** Until then, the
  running version may still be publishing its repository's `.git` folder.
- Your `.env` is still valid: whatever is written in it wins over what is derived from the domain.
- The migration only adds two columns, which earlier versions ignore. Going back does not require restoring the database.

[1.0.0]: https://github.com/xavki/launchpad-selfhosted/releases/tag/v1.0.0
