# Security policy

## Supported versions

| Version          | Security fixes |
| ---------------- | -------------- |
| 1.0.x            | Yes            |
| Earlier than 1.0 | No             |

Launchpad is in maintenance and run by a single person. Reports are handled, but with no guaranteed timeframe.

## How to report

**Do not open a public issue.** Use
[GitHub's private report](https://github.com/xavki/launchpad-selfhosted/security/advisories/new): only the reporter and
the maintainer can see it.

It helps to include:

- the version or commit;
- what can be achieved and from where: the Internet, a deployed app or the dashboard;
- the steps to reproduce it;
- the necessary logs, **without secrets**.

Once there is a fix, a new version and the advisory will be published. With your name, if you like.

## In scope

- Getting into the dashboard, or doing something from outside, without being the administrator.
- Triggering a deploy with a webhook that lacks the right signature.
- A deployed app reaching Docker, another app, Launchpad's data or Caddy's configuration; or the server, with the
  firewall rules in place.
- A secret leaking through the API, the dashboard or the logs, outside the documented exceptions.

## Out of scope

- The limits already described in [docs/security.md](docs/security.md). For example: a build can reach services on the
  server, short values are not hidden in logs and there is no second factor.
- Anything that requires already being the administrator, or having access to the server or Docker.
- Denial of service through traffic volume.
- Bugs in Docker, Caddy, PostgreSQL or Redis: report them to each project. They are in scope if the cause is how
  Launchpad uses them.
- Bugs in the apps you deploy.
