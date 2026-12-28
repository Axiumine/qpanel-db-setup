# qpanel-db-setup: traps

The traps of this repo, grouped by task. `CLAUDE.md` keeps the few that apply to every change; open the section your task needs.

- [Migrations](#migrations)
- [PostgreSQL server and roles](#postgresql-server-and-roles)
- [Secrets and logging](#secrets-and-logging)
- [Releases and the tarball](#releases-and-the-tarball)
- [Running the tests](#running-the-tests)
- [Layout](#layout)

## Migrations

⚠️ **Migrations are immutable once applied anywhere.** Fix a table with a new migration. The tests replay all of them, and
`test/__snapshots__/schema.txt` is the committed shape of the result: a change to it is a change to the schema, read the diff.

- **Kysely `Migrator` and `FileMigrationProvider` come from `kysely/migration`**, not from `kysely`. `migrateToLatest()` and
  `migrateDown()` return `{ error, results }` and never throw: look at `error`.
- **All pending migrations run in one transaction** on PostgreSQL. A migration cannot contain a statement that refuses a
  transaction (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE … ADD VALUE` used in the same run).
- **An `UPDATE` in a migration fires `set_updated_at`**, and turns `updated_at` into the migration's own time on every row it touches.
  A backfill that copies `updated_at` (`…secret-value-changed-at`) switches the trigger off for that statement and on again right
  after, in the same transaction; the test checks `tgenabled` afterwards. `secret.value_changed_at` is written only by a service that
  creates or replaces a password, never by `master-key rewrap`.
- **A secret's row is deleted by a trigger, not by a cascade.** `db_account.id_secret` and `app_database_user.id_secret` are
  `ON DELETE RESTRICT` toward `secret`, and an `AFTER DELETE` trigger on the owner deletes the `secret` row. Deleting a `secret`
  that is still referenced fails with `23001`, deleting an owner removes both.
- **SQLSTATEs the tests rely on**: `23502` not null, `23503` a parent that does not exist, `23001` a parent still in use
  (`ON DELETE RESTRICT`), `23505` unique, `23514` check, `42501` permission denied.
- **Stryker empties `sql\`…\`` templates** (its TemplateLiteral mutator), so a test that only runs a migration and checks
  nothing lets every statement mutate away. That is why the tests snapshot the whole catalog after each step, up and down, and
  commit the final snapshot. A new migration needs a behaviour test of every rule it adds, not only the snapshot.

## PostgreSQL server and roles

⚠️ **Never connect as a superuser, and never run `sql/bootstrap.sql` yourself.** Only the contents of `qpanel_test` may be changed
from here, through its migrator and app roles. The runner refuses any role that does not end in `_migrator`.

- **PostgreSQL 18 or later is required.** `uuidv7()` is built in from 18. Local PostgreSQL 16 (the guide's old test bed) cannot run the
  migrations, and CI's container is pinned to 19.0, the servers' version, by digest (`.github/workflows/gates.yml`).
- **Who owns `pg_hba` depends on the setup.** On a Patroni cluster it is Patroni's, not a file: a hand edit is erased at the next rewrite,
  and a narrower rule goes through `patronictl edit-config`, key `postgresql.pg_hba`. On plain PostgreSQL it is the file `pg_hba.conf`
  (`SHOW hba_file;`), edited as `postgres` and reloaded with `pg_reload_conf()`. Either way a `host all all <the LAN subnet> md5` line admits
  every qPanel role, and for a role with a SCRAM verifier an `md5` line runs SCRAM (docs/postgres.md, step 3).
- **The app role owns nothing**, so `audit_event` is append-only only because the migration revokes `UPDATE`, `DELETE` and
  `TRUNCATE` from it. The `DO` block derives the app role from `current_user` (`…_migrator` becomes `…_app`), so the same
  migration is right in all four environments. Never write a role name into a migration.
- **Default privileges give the app role every new table**, and Kysely's own two tables are new tables: migration
  `…000100-revoke-app-access-to-migration-tables` takes them back. A migration that creates a table the app role must not
  touch has to revoke it itself, and `describeSchema()` in `test/support/db.mts` will show the difference.
- **The backup role (`…_backup`) must be able to read every table**: `pg_dump` locks them all and fails on the first one it may
  not. Default privileges grant it `SELECT` on whatever the migrator creates, so a migration revokes nothing from it. A new schema
  would need its grants in `sql/bootstrap.sql`. A service's CI passes no `backup_password`: the script must never ask such a run
  for one, which a CI step proves. The integration tests do not use the role (`qpanel_test` has it only after a new bootstrap).

## Secrets and logging

⚠️ **Never print, log or echo a connection URL or a password.** `src/cli.mts` redacts the URL and its decoded password from every
message, including a driver's. Semgrep rule `qpanel-no-log-database-secret` fails the build on a `console.*` or `log.*` call that
names one.

⚠️ **Whatever rewrites the master key file reads it and renames over it inside `withFileLock`** (`src/masterKeyFile.mts`), with
every wait in between, the database count of `retire` included. A read outside the lock writes over a key added since, and its
secrets cannot be opened. A lock already there is never removed by the code.

⚠️ **No `pgcrypto`, no other extension.** Secrets are encrypted in the application (ADR-007), and the database never sees a key.
`citext` is the one extension, installed by `bootstrap.sql` into the `qpanel` schema, and the migrations write the type as
`qpanel.citext`. Semgrep rule `qpanel-no-server-side-crypto` fails the build on `pgcrypto` and on
`crypt()` / `gen_salt()` / `pgp_sym_*`.

## Releases and the tarball

⚠️ **The release runs no test (parent ADR-096).** Tag the commit a pull request left on `main`: the gates fail unless the tagged
tree is the head of a merged pull request whose `gates` check passed, with a coverage report a pull request run kept for it,
and GitHub keeps that report for 90 days. A tag that fails this check is burnt: fix through a pull request, bump the version.

⚠️ **A published release is the only way an edit here reaches a service's CI.** The package is what the services install, so a migration,
`sql/bootstrap.sql` or a runner change reaches them by being released: bump `version`, changelog, merge, push `main`, then push the
tag `v<version>`: `.github/workflows/release.yml` publishes it with npm trusted publishing (parent ADR-027; as qpanel-common, never
`npm publish` by hand, never `yarn link`, `file:` or `portal:` into a service; the one exception is the staged first publish of a
new package name, which npm needs before it takes a trusted publisher: ADR-045, ADR-048). The package is public
(`"access": "public"`, `@axiumine`, ADR-048): no token anywhere installs it, so whatever the tarball holds is readable by anyone, for good
(ADR-044's rule: no real host name, address or secret in `src/`, `sql/`, `redis/`, the README or the changelog). A new table is also a change to `qpanel-common`'s `db/schema.mts` and to its release, which a service
takes in the same range bump.

⚠️ **The tarball ships compiled JavaScript, and `files` is a whitelist.** Node refuses to strip types from a file under `node_modules`
(ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so `prepack` runs `yarn build` (`tsc -p tsconfig.build.json` into `dist/src` and
`dist/migrations`, `.mts` imports rewritten to `.mjs`, no source maps, no declarations). A `.map` or `.d.mts` beside a migration would make
Kysely's provider fail the run, and an `.mts` file in the tarball cannot run. The repo itself still runs the `.mts` files as they are. `dist/`
is generated and gitignored: never edit it, never commit it. `test/integration/package.test.mts` packs, extracts under a `node_modules` folder
and runs the installed bin; it lists the expected files by walking `src/` and `migrations/`, so a new source file needs no edit there, and
a new top-level path in `files` does. A dependency the compiled code imports must be in `dependencies`, or that test fails.

⚠️ **Keep `"bin": "dist/src/bin.mjs"` as a string.** Yarn rewrites a single bin that is named like the package to the bare path at every `yarn install`, so an object (`{ "qpanel-db-setup": … }`) passes on a machine that installed long ago and fails in CI's fresh install (0.10.0 was lost to this). After a `yarn add` check `git diff package.json`.

⚠️ **The bin is `dist/src/bin.mjs`, and the migrations folder is found next to it** (`MIGRATIONS_DIR` in `src/migrator.mts`, relative to the
module), never relative to the caller's working directory. Do not move `src/` and `migrations/` apart, and do not add a path that assumes the
repo layout. `create` refuses to run from a copy under `node_modules`.

## Running the tests

- **Node runs the `.mts` files directly** (native type stripping): imports need the `.mts` extension, and `tsconfig.json` has
  `erasableSyntaxOnly`, so no `enum`, no namespace, no parameter properties.
- ⚠️ **Stryker runs several workers only where each has a database of its own.** gates.yml sets `QPANEL_TEST_WORKERS` and
  creates `qpanel_test_w1` and up as copies of `qpanel_test`; `test/support/workerDatabase.mts` hands one to each test file.
  Whatever else two workers could share needs the same care: the package test builds under a lock, because `yarn build`
  rewrites the sandbox's one `dist/`, and a `pg_stat_activity` query filters on `current_database()`. A collision shows as a
  higher score, never as a red run, so `scripts/mutation-infra-check.mjs` reads the report afterwards (parent ADR-026).
- **Env files are found by walking up from the working directory** (`test/support/env.mts`), so the tests work from Stryker's
  sandbox, which is below the repo. `.env` is kept out of the sandbox (`ignorePatterns`); the tests load it from the real tree.
- **The CLI run by hand (`yarn migrate:up --test`) reads only the files at and above the checkout**, so a linked worktree with no env
  file of its own is not covered there: the hooks and the tests borrow the main working tree's file (`test/support/borrowedEnv.mts`).

## Layout

`src/` the runner (`bin.mts` is wiring only; no file is exempt from coverage), `migrations/` one file per
step named `YYYYMMDDHHMMSS-kebab-name.mts` with `up` and `down`, `test/unit` (no database), `test/integration` (`qpanel_test`),
`test/fixtures` (migration folders for the provider's unit tests), `sql/` and `redis/` (setup scripts, proven in CI),
`semgrep/` (our rules, plus the vendored registry packs refreshed by `semgrep/vendor/refresh.sh`).

The reference project is the blueprint's `BEs/marketplace-db-setup`: when this repo's docs are silent, do what it does.
