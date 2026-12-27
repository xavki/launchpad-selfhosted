# Contributing

Launchpad is a personal project, finished and in maintenance. Help is appreciated, but it will not grow in features.

## What fits

- **Bugs**, with the steps to reproduce them. Even better with a failing test.
- **Security issues**, always in private: [SECURITY.md](SECURITY.md).
- **Documentation** that is wrong, missing or hard to understand.
- Dependency **updates** that fix a bug or a vulnerability.

## What does not fit

New features, other Git or DNS providers, multiple users or multiple servers. They are not bad ideas: Launchpad is
built for one person and one server. If you need them, fork it (the license is MIT) or look at the alternatives.

Before preparing a large change, open an issue so we can talk about it first. That way no work is wasted.

## Before sending a change

Set up the environment as described in [docs/development.md](docs/development.md): Node 24, pnpm and Docker. Then:

```bash
pnpm lint          # formatting too: `pnpm format` fixes it
pnpm typecheck
pnpm test          # uses real PostgreSQL, Redis, Docker and Caddy
pnpm build
pnpm --filter @launchpad/web test:e2e    # if you touch the dashboard: its browser tests
```

CI runs all of this and also installs the whole platform (`pnpm test:instalacion`). That test needs port 80 free,
refuses to start if there is already a `.env` or a Launchpad on the machine, and deletes what it created when it ends.

- **A fixed bug comes with a test** that fails without the fix.
- **If what users or installers see changes**, update its document and [CHANGELOG.md](CHANGELOG.md).
- **No real secrets or data** in code, tests or screenshots. Use `example.com` and made-up values.
- **Every user-facing text goes in both languages**, as `tr('español', 'English')`. Code comments are in Spanish.

## Commits

Small, following [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```text
fix(worker): database errors report their cause, not the query or its parameters
docs: explain how to rotate the master key
```

Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`. The scope (`api`, `worker`, `web`, `shared`, `db`) is
optional. By sending a change you agree to publish it under the project's [MIT license](LICENSE).
