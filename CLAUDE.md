# qpanel-db-setup

qPanel's PostgreSQL schema (Kysely migrations) and the one-time setup scripts of a database, its roles and its Redis ACL user.
Not published, not imported by anyone, nothing listens on a port.

**Read the parent first**: `../../CLAUDE.md` (workspace rules: stack, git flow, secrets, CI). This file holds only the traps of
this repo. The reference project is the blueprint's `BEs/marketplace-db-setup`; when this file is silent, do what it does.

| Need | File |
|---|---|
| commands, what each migration creates, the gates | [`README.md`](./README.md) |
| roles, `bootstrap.sql`, Patroni and `pg_hba`, env lines, migrations how-to | [`docs/postgres.md`](./docs/postgres.md) |
| the Redis ACL user and its script | [`docs/redis.md`](./docs/redis.md) |
| every table and column, and why | parent `docs/data-model.md` |

## Hard rules

⚠️ **Migrations are immutable once applied anywhere.** Fix a table with a new migration. The tests replay all of them, and
`test/__snapshots__/schema.txt` is the committed shape of the result: a change to it is a change to the schema, read the diff.

⚠️ **Never connect as a superuser, and never run `sql/bootstrap.sql` yourself.** Only the contents of `qpanel_test` may be changed
from here, through its migrator and app roles. The runner refuses any role that does not end in `_migrator`.

⚠️ **Never print, log or echo a connection URL or a password.** `src/cli.mts` redacts the URL and its decoded password from every
message, including a driver's. Semgrep rule `qpanel-no-log-database-secret` fails the build on a `console.*` or `log.*` call that
names one.

⚠️ **No `pgcrypto`, no other extension.** Secrets are encrypted in the application (ADR-007), and the database never sees a key.
`citext` is the one extension, installed by `bootstrap.sql` into the `qpanel` schema, and the migrations write the type as
`qpanel.citext`. Semgrep rule `qpanel-no-server-side-crypto` fails the build on `pgcrypto` and on
`crypt()` / `gen_salt()` / `pgp_sym_*`.

⚠️ **Never run `yarn test:mutation` / `stryker` by hand.** `pre-push` and CI are its callers. To reproduce a survivor, apply the mutant
to the source by hand and run `yarn test`. Never lower a threshold in `vitest.config.mts` or `stryker.config.mjs`.

## Traps

- **PostgreSQL 18 is required.** `uuidv7()` is built in from 18. Local PostgreSQL 16 (the guide's old test bed) cannot run the
  migrations, and CI's service container is pinned to 18.7 by digest (`.github/workflows/gates.yml`).
- **`pg_hba` is Patroni's, not a file.** A hand edit is erased at the next rewrite. The cluster's
  `host all all 192.168.100.0/24 md5` admits every qPanel role, and for a role with a SCRAM verifier an `md5` line runs SCRAM.
  A narrower rule goes through `patronictl edit-config`, key `postgresql.pg_hba` (docs/postgres.md, step 3).
- **The app role owns nothing**, so `audit_event` is append-only only because the migration revokes `UPDATE`, `DELETE` and
  `TRUNCATE` from it. The `DO` block derives the app role from `current_user` (`…_migrator` becomes `…_app`), so the same
  migration is right in all four environments. Never write a role name into a migration.
- **Default privileges give the app role every new table**, and Kysely's own two tables are new tables: migration
  `…000100-revoke-app-access-to-migration-tables` takes them back. A migration that creates a table the app role must not
  touch has to revoke it itself, and `describeSchema()` in `test/support/db.mts` will show the difference.
- **Kysely `Migrator` and `FileMigrationProvider` come from `kysely/migration`**, not from `kysely`. `migrateToLatest()` and
  `migrateDown()` return `{ error, results }` and never throw: look at `error`.
- **All pending migrations run in one transaction** on PostgreSQL. A migration cannot contain a statement that refuses a
  transaction (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` used in the same run).
- **A secret's row is deleted by a trigger, not by a cascade.** `db_account.id_secret` and `app_database_user.id_secret` are
  `ON DELETE RESTRICT` toward `secret`, and an `AFTER DELETE` trigger on the owner deletes the `secret` row. Deleting a `secret`
  that is still referenced fails with `23001`, deleting an owner removes both.
- **SQLSTATEs the tests rely on**: `23502` not null, `23503` a parent that does not exist, `23001` a parent still in use
  (`ON DELETE RESTRICT`), `23505` unique, `23514` check, `42501` permission denied.
- **Stryker empties `sql\`…\`` templates** (its TemplateLiteral mutator), so a test that only runs a migration and checks
  nothing lets every statement mutate away. That is why the tests snapshot the whole catalog after each step, up and down, and
  commit the final snapshot. A new migration needs a behaviour test of every rule it adds, not only the snapshot.
- **Env files are found by walking up from the working directory** (`test/support/env.mts`), so the tests work from Stryker's
  sandbox, which is below the repo. `.env` is kept out of the sandbox (`ignorePatterns`); the tests load it from the real tree.
- **`.yarnrc.yml` has exactly three settings**: `nodeLinker`, `enableScripts: false`, `enableTelemetry: false`. No registry and
  no credential, ever (parent `CLAUDE.md`, §Package registry).
- **Node runs the `.mts` files directly** (native type stripping): imports need the `.mts` extension, and `tsconfig.json` has
  `erasableSyntaxOnly`, so no `enum`, no namespace, no parameter properties.

## Layout

`src/` the runner (`bin.mts` is wiring only and is exempt from coverage in `coverage-exempt.txt`), `migrations/` one file per
step named `YYYYMMDDHHMMSS-kebab-name.mts` with `up` and `down`, `test/unit` (no database), `test/integration` (`qpanel_test`),
`test/fixtures` (migration folders for the provider's unit tests), `sql/` and `redis/` (setup scripts, proven in CI),
`semgrep/` (our rules, plus the vendored registry packs refreshed by `semgrep/vendor/refresh.sh`).
