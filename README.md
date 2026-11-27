# qpanel-db-setup

qPanel's PostgreSQL schema and the runner that applies it, plus the commands that mint and rotate the master key and seed the
cookie-signing key set. Three things live here:

- **`sql/bootstrap.sql`** and **`redis/bootstrap-acl.sh`**: the one-time setup of an environment's database, roles and Redis ACL
  user, run by a superuser. Guides: [`docs/postgres.md`](./docs/postgres.md), [`docs/redis.md`](./docs/redis.md).
- **`migrations/`** and **`src/`**: the tables, and the [Kysely](https://kysely.dev) migrator that creates them, run by the
  environment's `qpanel_<env>_migrator` role.
- **`master-key` and `keygrip` commands** (`src/masterKey*.mts`, `src/secrets.mts`, `src/keygrip.mts`): the key ceremonies of an
  environment, built on the published `@thedoctorweb_agency/qpanel-common`. See [Master key and Keygrip](#master-key-and-keygrip).

Not a service and not a library: nothing listens on a port and nothing imports this package. Read the workspace
[`../../CLAUDE.md`](../../CLAUDE.md) first, then [`CLAUDE.md`](./CLAUDE.md) here for the traps of this repo.

## Run the migrations

Needs Node 26.13.1, Yarn 4 (`corepack enable`), the environment's database and roles from `sql/bootstrap.sql`, and
**PostgreSQL 18** (the tables use the built-in `uuidv7()`).

```bash
yarn install
cp env.example .env       # then fill in DATABASE_MIGRATOR_URL (never commit it)
yarn migrate:status       # every migration, applied or pending; changes nothing
yarn migrate:up           # apply every pending migration, all in one transaction
yarn migrate:down         # revert the last applied migration
yarn migrate:create add-client-index    # a new migration file, ready to fill in
```

`--test` on `up`, `down` or `status` targets `qpanel_test` through `DATABASE_MIGRATOR_URL_TEST` instead.

The runner connects only as a role named `*_migrator` and stops before doing anything otherwise. It never prints a connection
URL or a password. The bookkeeping tables are `qpanel.kysely_migration` and `qpanel.kysely_migration_lock`.

## What the migrations create

Every table is in the `qpanel` schema. Each has a `uuidv7()` primary key, except `admin` (the constant 1), `audit_event` (an
identity number) and the junction table (its two foreign keys). Each but `audit_event` has `created_at` / `updated_at`, the
second kept by a `BEFORE UPDATE` trigger. The tables follow the workspace's
[`docs/data-model.md`](../../docs/data-model.md).

| Migration | Creates |
|---|---|
| `…000000-create-enums-and-set-updated-at` | the enums `environment`, `db_engine`, `db_topology`, and `set_updated_at()` |
| `…000100-revoke-app-access-to-migration-tables` | takes Kysely's two bookkeeping tables away from the app role |
| `…000200-create-admin` | `admin`, a singleton: one row, enforced by `CHECK (id = 1)` |
| `…000300-create-secret` | `secret`, the credential vault (ciphertext, IV, tag, wrapped key, `key_version`) |
| `…000400-create-audit-event` | `audit_event`, append-only: the app role may only `INSERT` and `SELECT` |
| `…000500-create-registrar` … `…001000-create-service` | `registrar`, `client`, `client_note`, `domain`, `subdomain`, `service` |
| `…001100-create-datacenter` … `…001300-create-db-instance-node` | `datacenter`, `db_instance`, `db_instance_node` |
| `…001400-create-db-account` … `…001700-create-subdomain-app-database` | `db_account`, `app_database`, `app_database_user`, `subdomain_app_database` |
| `…001800-billing-fields` | the enum `invoice_frequency`; `domain` loses `currency` (EUR only), `annual_fee_cents` becomes `price_cents`, and it gains `invoice_frequency` and `payment_terms_days`; `service` gains an optional price, frequency and payment terms, all or none (ADR-019) |

A table that owns a secret (`db_account`, `app_database_user`) has an `AFTER DELETE` trigger that deletes its `secret` row, so a
deleted account leaves no ciphertext behind. Foreign keys that point at a parent that owns its children cascade; every other one
restricts.

## Master key and Keygrip

Every `secret` row is encrypted in the application (ADR-007): AES-256-GCM per value, a data key per secret, that key wrapped by
the **master key file** (`QPANEL_MASTER_KEY_PATH`, a ring of versions) and stamped with its `key_version`. These commands create
the file, rotate it, and seed the Keygrip key set that signs the refresh cookie. They use `@thedoctorweb_agency/qpanel-common`
for every cryptographic step (`^0.1.0`, installed from the registry like any consumer would); nothing here implements crypto.

```bash
yarn master-key mint --path <file>                  # a new ring: version 1, current. Refuses an existing file
yarn master-key add-version --path <file>           # add the next version and make it current (rotation, step 1)
yarn master-key rewrap [--test] --path <file>       # re-wrap every secret not on the current version (step 2)
yarn master-key retire <version> [--test] --path <file>   # drop a version nothing uses (step 3)

yarn keygrip seed                                    # first deploy: create the key set in Redis. Refuses when one exists
yarn keygrip rotate                                  # a new signing key in front, the old ones behind it
yarn keygrip retire <id>                             # drop one key that no longer signs, e.g. k1
```

Exit codes as the migration commands: `0` done, `1` the command failed, `2` a usage error. No command prints a key, a KEK, a
password, a connection URL or a token, and no error message quotes one: messages are fixed text, and a driver's message goes
through the same redaction as the migrator's (`src/cli.mts`). They print no secret id either.

### The master key file

- `mint` writes a new file with **mode 0600**, created exclusively (`wx`): an existing file, or a symbolic link, is refused and
  never touched. It also refuses a directory the group or the others can write to (`0o022`), `/tmp` included. It prints the
  path and the version only.
- `add-version` rewrites the file **atomically**: a temporary file in the same directory (`.<name>.<uuid>.tmp`, mode 0600),
  written, `fsync`ed, renamed over the file. A crash leaves the old file whole or the new one whole. It prints the versions in
  the file, never a key. Run it from a single shell: two concurrent `add-version` runs would each add the same next number and
  one would win silently.
- The file is read the way the services read it (`readMasterKeyRing`): a symbolic link, a file that is not a regular file, or
  any group/other permission bit is refused.
- Keep the file out of the repo and out of backups that other people can read. **Losing it destroys every secret** (parent
  `CLAUDE.md`, §Secrets): its backup procedure belongs to the production phase.

### Which database role `rewrap` and `retire` use

**The app role** (`qpanel_<env>_app`): `DATABASE_URL`, or `DATABASE_URL_TEST` with `--test`. Not the migrator, which the runner
above reserves for DDL. The reasons:

- **Least privilege.** The job is DML on `secret` (read the wrap, write `wrapped_dek`, `key_version`, `rotated_at`) and one
  `INSERT` into `audit_event`. It needs no DDL and no ownership. The app role already does exactly that in normal operation:
  the services write secrets and audit events as that role.
- **The audit log stays append-only.** `audit_event` is append-only only because the app role owns nothing and has `UPDATE`,
  `DELETE` and `TRUNCATE` revoked (migration `…000400`). A command running as the owner could rewrite the trail it is writing
  to; this one cannot.
- **The migrator stays a one-purpose role** (parent `CLAUDE.md`, §PostgreSQL: used only by `qpanel-db-setup`, never by a
  service). A key ceremony has no use for its URL, which also lives only in this repo's env file.
- The command **refuses any other role**: after connecting it reads `current_user` and stops unless the name ends in `_app`
  (`Refusing to run as "…": the master-key commands run only as a qpanel_<env>_app role.`), so a migrator or a superuser URL
  in `DATABASE_URL` does nothing. `mint`, `add-version` and the Keygrip commands touch no database.

### Rotating the master key, step by step

1. **`master-key add-version --path <file>`** on the host that holds the file. Version N+1 becomes the current one; the old
   versions stay in the file, so every existing secret still opens.
2. **Deploy.** Give every service that reads the master key the new file and restart it. From now on new and changed secrets
   are written under N+1. ⚠️ **Do not go on until every instance runs the new file**: a service with the old file cannot open a
   secret wrapped under N+1.
3. **`master-key rewrap --path <file>`** (add `--test` for `qpanel_test`). It re-wraps every secret whose `key_version` is not the
   current one. Only the wrapped data key, `key_version` and `rotated_at` change: the ciphertext, IV and tag of the value are
   untouched, so the cost is one unwrap and one wrap per secret, not a re-encryption of every value.
4. **`master-key retire <old version> --path <file>`** removes the old version from the file, **only if no secret still uses
   it**: it counts the rows first and refuses, with the file unchanged, otherwise. The current version cannot be retired.
   **Keep a copy of the old file until the oldest database backup you may restore has aged out**: a restore of an older dump
   brings back rows wrapped under the old version, and the retired key is the only thing that opens them.
5. Repeat step 4 for any older version still listed, then deploy the shortened file.

How `rewrap` works, and why it is safe to stop and repeat:

- **Batches.** Keyset pagination over `id`, **one transaction per 100 secrets**. Each batch reads the ids of the next rows that
  are not on the current version, then **locks them (`FOR UPDATE`) and checks again** which of them still are not on it, so a
  secret that a service writes while the run is going (always under the current version) is left alone and never overwritten
  with a wrap that no longer fits its ciphertext.
- **Verified before written.** Each new wrap is opened again with the ring before the row is updated (as `rewrapSecret`'s
  documentation advises). A row whose old key version is not in the ring, or that does not decrypt, is **counted, skipped and
  left as it is**, not retried in this run, and does not stop the others. The command then exits `1` with the count and no id.
- **Idempotent and resumable.** A run that is interrupted has committed whole batches; the next one finds the rest by the
  `key_version` column. A second run after a complete one re-wraps nothing and says so.
- **Audit.** One `audit_event` per run that did something: action `master_key_rewrapped`, entity type `secret`, `detail`
  `{ "toKeyVersion": N, "rewrapped": n, "failed": f }`. Counts only, no secret id. It is written even when the run later fails, so
  the batches that did commit are on record.
- **Output**: the ring's current version and versions, `Re-wrapped N secret(s) to key version C.`, and `Secrets by key version:
  …`, so the operator sees when `retire` becomes possible.
- ⚠️ The plaintext of a secret exists in this process for the moment of the check and nowhere else: it is never stored,
  printed, logged or put in an error. Run it from a host that is allowed to hold the master key file anyway.

### The Keygrip key set (first deploy)

`keygrip seed` creates the record that signs the refresh-token cookie (the `<REDIS_KEY>keygrip` hash in the cluster): version 1
with one key, `k1`, wrapped under `KEYGRIP_KEK`. Run it **once per environment, at the first deploy, before any service starts**.
It refuses when a record exists. `rotate` puts a new key in front and keeps the old ones behind it (cookies signed by an old key
still verify); `retire <id>` drops a key that no longer signs, and refuses the one that does. After `rotate` and `retire`
**restart every service** so that it reads the new set (the commands say so).

They read the variables `@axiumine/koa-utils`' Redis client reads: `REDIS_IS_CLUSTER=1` (a cluster only), `REDIS_DB1..3_HOST` /
`_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_KEY` (the user plus a colon, `qpanel_dev:`), plus `KEYGRIP_KEK`. These come
from the workspace's shared env layer; none of them goes in this repo's own env file. Every command (`src/bin.mts`) loads that
shared file itself, found by walking up from this repo, then this repo's own, so no direnv is needed; an exported value always
wins. The output has only the namespace, the
version and a fingerprint. A wrong `KEYGRIP_KEK` is refused (`KEYGRIP_KEK is not base64 of 32 bytes, or is not the key the
Keygrip record was wrapped under.`) and changes nothing. The record has no TTL, by design: a service cannot sign without it.

`--test` is refused by `mint`, `add-version` and the Keygrip commands (there is no test target to switch to). The integration
tests of the Keygrip commands run as `qpanel_dev` under `qpanel_dev:test:<run id>:` and delete only the keys they wrote.

## Tests and gates

```bash
yarn lint:check && yarn typecheck
yarn test:cov        # 100% statements, branches, functions and lines, plus the coverage audit
```

`test/unit` needs no database. `test/integration` runs against `qpanel_test` (`DATABASE_MIGRATOR_URL_TEST` from `.env`,
`DATABASE_URL_TEST` from the workspace `.env.shared`): it reverts and replays every migration, then proves each constraint,
foreign-key rule, trigger and privilege with a statement that must succeed or fail, and runs `master-key rewrap` and `retire`
over secrets that `qpanel-common` encrypted under rings of random keys made by the test. Never point those variables at another
database. The Keygrip tests (`test/integration/keygrip.test.mts`) also need the Redis variables of the workspace's shared env
layer, as `qpanel_dev`: `test/support/redis.mts` refuses any other user, works under `qpanel_dev:test:<run id>:` and deletes only
the keys it saw (the ACL has no `SCAN`). `yarn test:mutation` (Stryker, break at 100) is run by `pre-push` and CI, never by hand.

The same gates run in the git hooks (`.githooks/`, armed by `yarn install`) and in `.github/workflows/gates.yml`, which also
proves `sql/bootstrap.sql` and `redis/bootstrap-acl.sh` against PostgreSQL 18.7 and a Redis cluster.
