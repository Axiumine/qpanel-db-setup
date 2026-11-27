# qpanel-db-setup

qPanel's PostgreSQL schema and the runner that applies it. Two things live here:

- **`sql/bootstrap.sql`** and **`redis/bootstrap-acl.sh`**: the one-time setup of an environment's database, roles and Redis ACL
  user, run by a superuser. Guides: [`docs/postgres.md`](./docs/postgres.md), [`docs/redis.md`](./docs/redis.md).
- **`migrations/`** and **`src/`**: the tables, and the [Kysely](https://kysely.dev) migrator that creates them, run by the
  environment's `qpanel_<env>_migrator` role.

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

## Tests and gates

```bash
yarn lint:check && yarn typecheck
yarn test:cov        # 100% statements, branches, functions and lines, plus the coverage audit
```

`test/unit` needs no database. `test/integration` runs against `qpanel_test` (`DATABASE_MIGRATOR_URL_TEST` from `.env`,
`DATABASE_URL_TEST` from the workspace `.env.shared`): it reverts and replays every migration, then proves each constraint,
foreign-key rule, trigger and privilege with a statement that must succeed or fail. Never point those variables at another
database. `yarn test:mutation` (Stryker, break at 100) is run by `pre-push` and CI, never by hand.

The same gates run in the git hooks (`.githooks/`, armed by `yarn install`) and in `.github/workflows/gates.yml`, which also
proves `sql/bootstrap.sql` and `redis/bootstrap-acl.sh` against PostgreSQL 18.7 and a Redis cluster.
