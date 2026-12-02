# qpanel-db-setup

qPanel's PostgreSQL schema (Kysely migrations) and the one-time setup scripts of a database, its roles and its Redis ACL user.
The **private** npm package `@thedoctorweb_agency/qpanel-db-setup` (ADR-022): no port, no importer; the services' CI installs it.

Workspace rules (git flow, secrets, gates, CI) are in `../../CLAUDE.md`; not repeated here.

## Always

- ⚠️ Migrations are immutable once applied: fix a table with a new one, and test every rule it adds. `test/__snapshots__/schema.txt` is the schema (docs/traps.md#migrations).
- ⚠️ Never connect as a superuser, never run `sql/bootstrap.sql` yourself; only `qpanel_test` changes from here (docs/traps.md#postgresql-server-and-roles).
- ⚠️ Never print, log or echo a connection URL or password (docs/traps.md#secrets-and-logging).
- ⚠️ No `pgcrypto` and no extension but `citext`, written `qpanel.citext`.
- The app role owns nothing and gets every new table by default: a table it must not touch is revoked in its own migration.
- An edit reaches a service only through a release (tag `v<version>`); a new table also changes qpanel-common's `db/schema.mts` (docs/traps.md#releases-and-the-tarball).
- `dist/` is generated: never edit or commit it. The tarball ships compiled JS and `files` is a whitelist.

## Read before you

| You are about to | Read |
|---|---|
| run the commands, know what a migration creates, use it from a service's CI | `README.md` |
| write a migration or its tests | `docs/traps.md#migrations`, `docs/postgres.md` |
| touch roles, `pg_hba`, `bootstrap.sql` | `docs/traps.md#postgresql-server-and-roles`, `docs/postgres.md` |
| touch the Redis ACL user | `docs/redis.md` |
| release, or change what the tarball ships | `docs/traps.md#releases-and-the-tarball`, `../../docs/packages-and-releases.md`, `CHANGELOG.md` |
| run the tests or the hooks | `docs/traps.md#running-the-tests`, `../../docs/ci-and-hooks.md` |
| find a file | `docs/traps.md#layout` |
| know a table, a column or why | `../../docs/data-model.md` |
| handle a secret, a key or a log line | `docs/traps.md#secrets-and-logging`, `../../docs/secrets-and-auth-rules.md` |
| know the environments | `../../docs/environments.md` |
