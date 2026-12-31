# qpanel-db-setup

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Axiumine/qpanel-db-setup/badge)](https://scorecard.dev/viewer/?uri=github.com/Axiumine/qpanel-db-setup)
[![OpenSSF Best Practices of qPanel](https://www.bestpractices.dev/projects/17444/badge)](https://www.bestpractices.dev/projects/17444)

qPanel's PostgreSQL schema and the runner that applies it, plus the commands that mint and rotate the master key and seed the
cookie-signing key set. Published as the public npm package `@axiumine/qpanel-db-setup` (ADR-022, ADR-048), so that a
service's CI can build the real schema: see [Use from a service's CI](#use-from-a-services-ci). Three things live here:

- **`sql/bootstrap.sql`** and **`redis/bootstrap-acl.sh`**: the one-time setup of an environment's database, roles and Redis ACL
  user, run by a superuser. Guides: [`docs/postgres.md`](./docs/postgres.md), [`docs/redis.md`](./docs/redis.md).
- **`migrations/`** and **`src/`**: the tables, and the [Kysely](https://kysely.dev) migrator that creates them, run by the
  environment's `qpanel_<env>_migrator` role.
- **`master-key` and `keygrip` commands** (`src/masterKey*.mts`, `src/secrets.mts`, `src/keygrip.mts`): the key ceremonies of an
  environment, built on the published `@axiumine/qpanel-common`. See [Master key and Keygrip](#master-key-and-keygrip).
- **`session-key` and `admin` commands** (`src/admin.mts`, `src/stdin.mts`, `src/password.mts`): the public half of the session signing key,
  and the way out of a forgotten password. See [Session keys](#session-keys) and
  [Resetting the admin password](#resetting-the-admin-password).

Not a service and not a library: nothing listens on a port and no code imports this package. It is a tool, installed for its bin
(`qpanel-db-setup`) and for the files it carries. Read the workspace [`../../CLAUDE.md`](../../CLAUDE.md) first, then
[`CLAUDE.md`](./CLAUDE.md) here, and [`docs/traps.md`](./docs/traps.md) for the traps of this repo, by task.

## Run the migrations

Needs Node 26.15.1, Yarn 4 (`corepack enable`), the environment's database and roles from `sql/bootstrap.sql`, and
**PostgreSQL 19** (the tables use the built-in `uuidv7()`, new in 18).

```bash
yarn install
cp env.example .env       # then fill in DATABASE_MIGRATOR_URL (never commit it)
yarn migrate:status       # every migration, applied or pending; changes nothing
yarn migrate:up           # apply every pending migration, all in one transaction
yarn migrate:down         # revert the last applied migration
yarn migrate:create add-client-index    # a new migration file, ready to fill in
```

`--test` on `up`, `down` or `status` targets `qpanel_test` through `DATABASE_MIGRATOR_URL_TEST` instead. The installed package's bin spells
the same commands `qpanel-db-setup migrate up|down|status [--test]`, and a checkout takes that spelling too.

The runner connects only as a role named `*_migrator` and stops before doing anything otherwise. It never prints a connection
URL or a password. The bookkeeping tables are `qpanel.kysely_migration` and `qpanel.kysely_migration_lock`.

### Infisical

With the five `INFISICAL_*` settings of the workspace's `env.shared.example`, the commands that read a variable
(`migrate`, `keygrip`, `master-key status`, `rewrap` and `retire`) first fill what is still unset from the self-hosted Infisical:
`DATABASE_MIGRATOR_URL`, `DATABASE_URL`, `KEYGRIP_KEK` and the `REDIS_*` names, from the folder `/shared`
(`INFISICAL_SECRET_PATHS` names others). What is already set wins, the command prints the names it took, and a load that
fails ends it before anything is touched. For `create`, `master-key mint` and `add-version` Infisical is never asked
(parent ADR-040).

With `--test` a command asks only when the one `*_TEST` URL it reads has no value, and for that URL alone, from the folders
`/shared` and `/qpanel-db-setup` (parent ADR-041). Both folders must exist. The hooks and the tests never ask Infisical: what they need
comes from the shell or an env file. CI has no `INFISICAL_*` setting and never asks.

⚠️ The migrator's URL goes in a project of its own, never in one a service's identity can read: set that project's
settings, and `INFISICAL_SECRET_PATHS=/`, for the migrating run only.

## Use from a service's CI

A service's integration tests need the `qpanel` schema in a throwaway PostgreSQL 19.0 container. The runners hold no GitHub
credential for another repo, and the package is public, so the service installs it without any npm token
instead of cloning this repo, and builds the same schema the repo's own CI and production build: `sql/bootstrap.sql`, then every
migration. No hand copy of a table.

1. **A dev dependency** of the service: `"@axiumine/qpanel-db-setup": "^0.14.0"`. It pulls in
   `@axiumine/qpanel-common`, which a service has anyway. A new migration reaches a service's CI only after a release of
   this package and a range bump, like `qpanel-common`.
2. **The job** starts a throwaway PostgreSQL 19.0 with `docker run`, not as a `services:` entry (parent ADR-099; a `gates.yml`
   of this workspace has the step, which sets `PG_CONTAINER` and `PG_HOST_PORT`), and has throwaway passwords (the migrator's,
   the app's), then, after `yarn install --immutable`:

   ```yaml
   - name: Bootstrap PostgreSQL (sql/bootstrap.sql -v env=test)
     run: >-
       docker exec -i "$PG_CONTAINER"
       psql -U postgres -v ON_ERROR_STOP=1 -v env=test
       -v migrator_password="$CI_MIGRATOR_PASSWORD" -v app_password="$CI_APP_PASSWORD"
       -f - < node_modules/@axiumine/qpanel-db-setup/sql/bootstrap.sql

   - name: Point the service at the throwaway PostgreSQL
     run: |
       {
         echo "DATABASE_MIGRATOR_URL_TEST=postgresql://qpanel_test_migrator:${CI_MIGRATOR_PASSWORD}@127.0.0.1:${PG_HOST_PORT:?}/qpanel_test?sslmode=disable"
         echo "DATABASE_URL_TEST=postgresql://qpanel_test_app:${CI_APP_PASSWORD}@127.0.0.1:${PG_HOST_PORT:?}/qpanel_test?sslmode=disable"
       } >> "$GITHUB_ENV"

   - name: Apply the migrations
     run: yarn qpanel-db-setup migrate up --test
   ```

   `bootstrap.sql` also creates the read-only role the dumps are made with, `qpanel_test_backup`. A service needs no password
   for it: a run that passes `migrator_password` or `app_password` is never asked for `backup_password`, and without
   `-v backup_password=…` the role has none and cannot log in with one. A job written before the role existed works unchanged.

   `bootstrap.sql` runs as the container's superuser, the one place a superuser is used, and is idempotent (a second run creates
   nothing). It goes through `docker exec` and `-f -` because the runner hosts may lack `psql`; with one, the same file is the
   `-f node_modules/@axiumine/qpanel-db-setup/sql/bootstrap.sql` of a plain `psql -h 127.0.0.1 -p <port> -U postgres`.
   The migrations run as `qpanel_test_migrator` through `DATABASE_MIGRATOR_URL_TEST`; the service and its tests use
   `DATABASE_URL_TEST`, the app role, which has no DDL. `migrate status --test` lists what is applied.
3. **Nothing else is needed**: the compiled migrations are inside the package and the bin finds them there, not under the
   service's working directory. `redis/bootstrap-acl.sh` is in the package too (`node_modules/@axiumine/qpanel-db-setup/redis/`),
   for a job that builds its Redis ACL user the same way.

The package ships compiled JavaScript (`dist/src`, `dist/migrations`) because Node refuses to strip types from a file under
`node_modules`; `yarn build` (`tsc -p tsconfig.build.json`) makes it and `prepack` runs it, so a tarball cannot go out without it.
`test/integration/package.test.mts` packs the real tarball, extracts it under a `node_modules` folder and runs the installed bin
against `qpanel_test`, as a service does.

## Releasing

**Releases go by tag only** (parent ADR-027, as `qpanel-common`): bump `version`, update `CHANGELOG.md`, merge into `main`, push
`main`, then push the tag `v<version>`. `.github/workflows/release.yml` publishes it:

1. **gates**: `gates.yml`, called as a workflow, on `runner4`. It runs no test (parent ADR-096): it fails unless
   the tagged tree is the head of a pull request merged into `main` whose `gates` check passed, and Qodana reads the coverage
   report that pull request run kept (90 days). Mutation testing runs here;
2. **build**, on `ubuntu-24.04` (GitHub-hosted, parent ADR-052): refuses a tag that is not `v<version of package.json>` or a commit that is not on `main`, builds the
   tarball, records its SHA-256 and uploads it as an artifact kept for one day;
3. **publish**, on `ubuntu-24.04` too: checks the SHA-256 and runs `npm publish` on the tarball with npm
   trusted publishing (OIDC). It checks out nothing, installs nothing and holds no token.

The package's trusted publisher on npmjs.org names this repository and the file `release.yml` (set once by the owner). Never
publish by hand, with `npm publish` or `npm stage publish` (the `yarn upload` script that wrapped it is gone).
Registry and credentials: [`../../docs/packages-and-releases.md`](../../docs/packages-and-releases.md).

## What the migrations create

Every table is in the `qpanel` schema. Each has a `uuidv7()` primary key, except `admin` (the constant 1), `email_change` (the id of its
admin), `audit_event` (an identity number) and the junction table (its two foreign keys). Each but `audit_event` has `created_at` / `updated_at`, the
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
| `…20261128000000-secret-value-changed-at` | `secret.value_changed_at`, when the value last changed (default `now()`, backfilled from `updated_at`); `master-key rewrap` never writes it |
| `…20261130000000-db-instance-environments` | `db_instance.environment` becomes `environments text[]`: at least one of the four environments, none twice, no NULL (ADR-033); a shared instance gets all four |
| `…20261130120000-create-server` | `server` (a machine of a datacenter, its name unique there ignoring case); `service` gains an optional `id_server` and `host` (`localhost`, IPv4 or IPv6, only with a server); server, host and port are unique together, `localhost` counting as `127.0.0.1` |
| `…20261130200000-create-server-ssh-access` | `ssh_access` (where a server's SSH daemon answers: host, port, knock sequences, pause, open time, the SSH user of another server it is reached through), `ssh_user` (accounts, with the ways to log in) and `ssh_key` (keys, FIDO2 security keys and certified keys); their passwords, one-time seeds, private keys, passphrases and PINs are `secret` rows deleted with them |
| `…20261201000000-ssh-login-per-way` | `ssh_login` (a way to log in of an SSH user: its place, its methods, and a password, a one-time code secret and notes of its own, ADR-043), filled from `ssh_user`, which loses `logins`, its two secrets and `notes`; the `secret` rows are not touched. Going back refuses while a user keeps two passwords or two one-time code secrets |
| `…20261214000000-registrar-website-url-scheme` | a registrar's `website_url` must be an `http` or `https` address |
| `…20261214000100-audit-secret-changes` | every secret created, replaced or removed leaves an `audit_event` row |
| `…20261221000000-create-ssh-address` | `ssh_address`: the other addresses of a server with SSH access, eight at most, in order, each with a label, a host and a port |
| `…20261221000100-create-ssh-host-key` | `ssh_host_key`: the public keys a server's SSH daemon identifies itself with, one line `<type> <base64>` each |
| `…20261221000200-create-ssh-identity` | `ssh_identity`, a key that many SSH users share, with the rules and secrets of `ssh_key`, and `ssh_user_identity`, who uses it (an identity in use cannot be deleted) |
| `…20261221000300-ssh-login-gssapi-hostbased` | `ssh_login.methods` also takes `gssapi-with-mic` and `hostbased`; going back refuses while a row uses one |
| `…20261221000400-create-service-credential` | the enum `service_credential_kind` and `service_credential`: how to reach a service (panel, SFTP, FTP, API key), with an `url` without user name or password, a user name and a secret |
| `…20261221000500-create-domain-reminder` | `domain_reminder`: the expiry reminders already mailed, one per domain, expiry date and threshold |
| `…20261222000000-service-url-version-repository` | `service` gains an optional `url` (`http` or `https`, no user name or password), `version` (1 to 100 characters, no control character) and `repository_url` (`http`, `https`, `ssh` without a password, or `git@host:path`); an address has at most 2048 characters |
| `…20261222120000-create-email-change` | `email_change`: the pending change of the admin's email, one row at most: the SHA-256 of the mailed token, the old and the new address, what the `admin` row was at the request, and when it expires. It goes with its admin |
| `…20261223000000-server-ip-addresses` | `server` gains `public_ipv4`, `public_ipv6`, `private_ipv4`, `private_ipv6` and `floating_ips`, `inet[]` lists, empty by default, 32 addresses each at most, each entry one host (of the column's family; either one for `floating_ips`), not unique between servers |
| `…20261223120000-server-hardware-and-iso-images` | `iso_image` (the list of ISO images: a name unique ignoring case, an optional picture); `server` gains optional `cpu_count`, `ram_gb`, `monthly_price_cents`, `renewal_months` (1, 2, 4, 6, 12, 24, 36 or 48) and `id_iso_image`; `server_disk` (a server's disks in order, each a size in GB and `hdd`, `sata` or `nvme`) |
| `…20261223123000-datacenter-geo-region` | `datacenter` gains `geo_region` (the name OpenStreetMap gives the place) with `latitude` and `longitude`, all three or none, and needs `region` or `geo_region` (`NOT VALID`: a row written before is asked for one at its next save); `datacenter_map_view` holds the centre and zoom the datacenter map was left at, one row per admin |
| `…20261224000000-db-instance-node-server` | `db_instance_node` loses `host` and `port` and gains `id_server` (the server it runs on; a server with a node cannot be deleted); `db_instance_node_address` (what a node listens on, in order, each entry an optional host and port: a missing one is the server's address or the engine's port) |
| `…20261226000000-datacenter-providers` | `datacenter_provider` (the providers of the settings: a name unique ignoring case, an optional `http(s)` website, user name and password, the password a `secret` row deleted with it); `datacenter` loses the free text `provider` and gains `id_datacenter_provider` (a provider a datacenter names cannot be deleted), filled from that text |
| `…20261226120000-datacenter-provider-logo-color` | `datacenter_provider` gains an optional logo (`logo_mime`, `logo_bytes`, the rules of a registrar's icon) and an optional `color` (`#rrggbb`, lower case) for its datacenters on the map |
| `…20261226180000-datacenter-detail-map-view` | `datacenter_detail_map_view` holds the centre and zoom the map of one datacenter was left at, one row per datacenter, gone with it and dropped when its coordinates change |
| `…20261226200000-create-page-note` | `page_note` holds the note of one page of the panel, keyed by the page's path (starting with `/`), its body never empty |
| `…20261226210000-server-public-ipv6-prefix` | `server.public_ipv6` also takes a prefix length, such as `2001:db8::/64` |
| `…20261226230000-server-renewal-date` | `server` gains an optional `renewal_date`, the day its `renewal_months` count from |
| `…20261226235000-server-monthly-price-currency` | `server.monthly_price_currency`, the currency of its monthly price: `eur` (the default), `usd`, `gbp` or `chf` |
| `…20261226235900-server-gpus` | `gpu` (the GPU models of the settings: a name unique ignoring case; a model a server has cannot be deleted); `server_gpu` (a server's GPUs in order, one row per model with its quantity, gone with the server) |
| `…20261227000000-server-raid-groups` | the enums `raid_kind` (`hardware`, `software`) and `raid_level` (`raid0`, `raid1`, `raid5`, `raid6`, `raid10`, `raid50`, `raid60`); `server_raid_group` (a server's RAID groups in order); `server_disk` gains `id_raid_group` (its group, or none; a group's disks go with it), and its `position` counts within the group |
| `…20261227010000-server-reverse-dns` | `server_reverse_dns` holds the reverse DNS name of a server's public address, one per address at most, gone with the server or when the address leaves its public lists |
| `…20261227020000-app-database-user-auth-database` | `app_database_user.auth_database`, the database an application database user authenticates against (MongoDB's `authSource`), nullable |
| `…20261227030000-svg-logos` | `registrar.icon_mime`, `datacenter_provider.logo_mime` and `iso_image.image_mime` take `image/svg+xml` too |
| `…20261227040000-ssh-user-account` | `ssh_user.shell`, `ssh_user.notes` and `ssh_user.id_password_secret` (the account's password, a `secret` row that goes with its user), all nullable; going back refuses while a user keeps an account password |
| `…20261227050000-create-server-system-user` | `server_system_user` (an account of a server's operating system: its name, unique on the server, and optionally its shell, a note and its password, a `secret` row that goes with it) |
| `…20261227060000-drop-ssh-user-account` | `ssh_user` loses `shell`, `notes` and `id_password_secret`; refuses while an SSH user holds any of them |
| `…20261228000000-lan-domains` | the enum `domain_kind`; `domain.kind` (`public` or `lan`): a LAN website has no registrar, expiry date, price, invoicing or auto renewal and an optional client, a public domain requires them all |
| `…20261231000000-server-cpu-network-cards-and-models` | `server.model`; its CPU (`cpu_kind` virtual or physical, `cpu_model`, and for a physical one `cpu_cores` and `cpu_threads`, `cpu_count` being its sockets); `server_disk.model`, `nvme_gen` and `sata_speed_mbps`; `server_network_card` (a server's network cards in order: ports, speed, model, gone with the server) |
| `…20261231120000-db-engine-neo4j-qdrant` | `db_engine` gains `neo4j` and `qdrant`; going back refuses while an instance runs one of them |

A table that owns a secret (`db_account`, `app_database_user`, `datacenter_provider`) has an `AFTER DELETE` trigger that deletes its `secret` row, so a
deleted account leaves no ciphertext behind. Foreign keys that point at a parent that owns its children cascade; every other one
restricts.

## Master key and Keygrip

Every `secret` row is encrypted in the application (ADR-007): AES-256-GCM per value, a data key per secret, that key wrapped by
the **master key file** (`QPANEL_MASTER_KEY_PATH`, a ring of versions) and stamped with its `key_version`. These commands create
the file, rotate it, and seed the Keygrip key set that signs the refresh cookie. They use `@axiumine/qpanel-common`
for every cryptographic step (`^0.18.1`, installed from the registry like any consumer would); nothing here implements crypto.

```bash
yarn master-key mint --path <file>                  # a new ring: version 1, current. Refuses an existing file
yarn master-key add-version --path <file>           # add the next version and make it current (rotation, step 1)
yarn master-key status [--test] --path <file>       # the file's versions and the secrets on each; changes nothing
yarn master-key rewrap [--test] --path <file>       # re-wrap every secret not on the current version (step 2)
yarn master-key retire <version> [--test] --path <file>   # drop a version nothing uses (step 3)

yarn keygrip seed                                    # first deploy: create the key set in Redis. Refuses when one exists
yarn keygrip rotate                                  # a new signing key in front, the old ones behind it
yarn keygrip retire <id>                             # drop one key that no longer signs, e.g. k1
yarn keygrip status                                  # version, fingerprint, who holds which version; changes nothing
yarn keygrip undo                                    # after a rotate: the previous key signs again
yarn keygrip rewrap                                  # the same keys under a new KEK (KEYGRIP_KEK_NEW)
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
  the file, never a key.
- `add-version` and `retire` hold a **lock**, `<file>.lock` beside the file (empty, mode 0600, created exclusively), from the
  read of the file to the rename: two of them at once would each write what it read, and the key the other had added would be
  gone, with every secret under it. The second one is refused and the file is unchanged. A command that is killed leaves the
  lock behind. No command removes a lock it did not make: delete it yourself, **only when no `master-key` command is running
  on that file** (on any host that shares it).
- The file is read the way the services read it (`readMasterKeyRing`): a symbolic link, a file that is not a regular file, or
  any group/other permission bit is refused.
- Keep the file out of the repo and out of backups that other people can read. **Losing it destroys every secret** (parent
  [`docs/secrets-and-auth-rules.md`](../../docs/secrets-and-auth-rules.md)): its backup procedure belongs to the production phase.

### Which database role `rewrap` and `retire` use

**The app role** (`qpanel_<env>_app`): `DATABASE_URL`, or `DATABASE_URL_TEST` with `--test`. Not the migrator, which the runner
above reserves for DDL. The reasons:

- **Least privilege.** The job is DML on `secret` (read the wrap, write `wrapped_dek`, `key_version`, `rotated_at`) and one
  `INSERT` into `audit_event`. It needs no DDL and no ownership. The app role already does exactly that in normal operation:
  the services write secrets and audit events as that role.
- **The audit log stays append-only.** `audit_event` is append-only only because the app role owns nothing and has `UPDATE`,
  `DELETE` and `TRUNCATE` revoked (migration `…000400`). A command running as the owner could rewrite the trail it is writing
  to; this one cannot.
- **The migrator stays a one-purpose role** ([`../../docs/environments.md`](../../docs/environments.md): used only by `qpanel-db-setup`, never by a
  service). A key ceremony has no use for its URL, which also lives only in this repo's env file.
- The command **refuses any other role**: after connecting it reads `current_user` and stops unless the name ends in `_app`
  (`Refusing to run as "…": the master-key commands run only as a qpanel_<env>_app role.`), so a migrator or a superuser URL
  in `DATABASE_URL` does nothing. `mint`, `add-version` and the Keygrip commands touch no database.

`master-key status` is the one to run before and after a step: it reads the file and counts the secrets on each key
version, and prints the current version, the versions in the file and how many secrets still wait for a `rewrap`. It writes
nothing. It exits `1` when a secret is on a version the file does not have: that file cannot open it.

### Rotating the master key, step by step

1. **`master-key add-version --path <file>`** on the host that holds the file. Version N+1 becomes the current one; the old
   versions stay in the file, so every existing secret still opens.
2. **Deploy.** Give every service that reads the master key the new file and restart it. From now on new and changed secrets
   are written under N+1. ⚠️ **Do not go on until every instance runs the new file**: a service with the old file cannot open a
   secret wrapped under N+1.
3. **`master-key rewrap --path <file>`** (add `--test` for `qpanel_test`). It re-wraps every secret whose `key_version` is not the
   current one. Only the wrapped data key, `key_version` and `rotated_at` change: the ciphertext, IV and tag of the value are
   untouched, so the cost is one unwrap and one wrap per secret, not a re-encryption of every value. `value_changed_at` is never
   written: a re-wrap is not a new value, so the age of a secret survives it (`updated_at` moves, by its trigger).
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

### The Keygrip key set

`keygrip seed` creates the record that signs the refresh-token cookie (the `<REDIS_KEY>keygrip` hash in the cluster): version 1
with one key, `k1`, wrapped under `KEYGRIP_KEK`. Run it **once per environment, at the first deploy, before any service starts**.
It refuses when a record exists. `rotate` puts a new key in front and keeps the old ones behind it (cookies signed by an old key
still verify); `retire <id>` drops a key that no longer signs, and refuses the one that does. Key ids are `k1`, then one
higher at each rotation.

Every change writes the record as the next version, and two commands at once cannot both write it: the loser is refused
(`Another command is changing the Keygrip key set`), and nothing is half-written. A service that watches the record (`watchKeygrip` of
`@axiumine/qpanel-common`) reads a new version within 10 seconds and keeps a new signing key for verification
only for 60 seconds, so that every service holds it before any signs with it: **no restart is needed after `rotate`,
`retire` or `undo`**. A service that does not watch reads the set at its start: restart it.

`keygrip status` shows the version, the fingerprint, the number of keys and, for every watching service, the version it
holds (`Holders: 3 of 3 on version 4.`). It changes nothing, and it proves that `KEYGRIP_KEK` opens the record. A service
that is down, or that does not watch, is not listed.

#### Undoing a rotation

`keygrip undo` makes the previous signing key the signer again. **The newer key stays in the set, for verification**, so
no session ends, whatever order the services take the change in. It is safe while the services run:

1. `keygrip undo`. It names the key it demoted.
2. `keygrip status` until every holder is on the new version (seconds). Restart a service that stays behind.
3. When the newer key must not be trusted any more (it leaked, or it is not wanted), `keygrip retire <its id>`. From then on
   a cookie it signed is refused and that browser logs in again. Do this only after step 2: a service that has not taken the
   undo still signs with that key.

A second `undo` swaps the two back. A key that was retired does not come back.

#### Changing `KEYGRIP_KEK`

`keygrip rewrap` wraps the same keys under a new KEK, so no session ends. It reads the current KEK from `KEYGRIP_KEK` and
the new one from `KEYGRIP_KEK_NEW`, both from the environment, never from the command line.

1. Make the new value (`openssl rand -base64 32`) where only its owner reads it. Check `keygrip status` first.
2. With both variables set, `keygrip rewrap`. A running service keeps the keys it holds; it cannot read the new record, and
   says so at every poll until it is restarted.
3. **At once**, set `KEYGRIP_KEK` to the new value in the environment of every service that reads it and restart them one at a
   time (logout, then refresh, then public). ⚠️ From step 2 until then a service that restarts with the old KEK does not start.
4. `keygrip status`: every holder on the new version. ⚠️ **No `rotate`, `retire` or `undo` before that**: a service still on
   the old KEK could not read the change and would refuse the cookies of the others.
5. Remove `KEYGRIP_KEK_NEW`, and keep the old KEK only as long as a backup of the Redis record may be restored.

They read the variables `@axiumine/koa-utils`' Redis client reads: `REDIS_IS_CLUSTER=1` (a cluster only), `REDIS_DB1..3_HOST` /
`_PORT`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_KEY` (the user plus a colon, `qpanel_dev:`), plus `KEYGRIP_KEK`. These come
from the workspace's shared env layer; none of them goes in this repo's own env file. Every command (`src/bin.mts`) loads that
shared file itself, found by walking up from this repo, then this repo's own, so no direnv is needed; an exported value always
wins. The output has only the namespace, the
version and a fingerprint. A wrong `KEYGRIP_KEK` is refused (`KEYGRIP_KEK is not base64 of 32 bytes, or is not the key the
Keygrip record was wrapped under.`) and changes nothing. The record has no TTL, by design: a service cannot sign without it.

`--test` is refused by `mint`, `add-version` and the Keygrip commands (there is no test target to switch to). The integration
tests of the Keygrip commands run as `qpanel_dev` under `qpanel_dev:test:<run id>:` and delete only the keys they wrote.

## Session keys

Every session hash in Redis carries an Ed25519 signature (parent ADR-053), so that a writer of Redis cannot forge a login. The private key,
`SESSION_SIGNING_KEY` (base64 of 32 random bytes: `openssl rand -base64 32`), is held by the two services that write sessions (login and
refresh). The services that only read them (resource, logout) and this CLI hold the public key, `SESSION_VERIFY_KEY`, which is not a secret.

```bash
yarn session-key public       # prints SESSION_VERIFY_KEY for the SESSION_SIGNING_KEY in the environment
```

It prints one line, the public key, and never the private one. It touches no database, no Redis and no server.

## Resetting the admin password

The way out of a forgotten password or a lock-out, run on a host that holds the database and Redis settings of the environment (the
workspace's shared env layer, as for Keygrip) and `SESSION_VERIFY_KEY`:

```bash
read -rs P && printf '%s\n' "$P" | yarn admin reset-password [--test] [--address <ip>]...
```

The **new password comes in on standard input**, its first line. It is never an argument (a command line is on `ps`, in the shell history
and in a CI log), never an environment variable, and a terminal is refused: it would show what is typed. The command reads the admin's
email, holds the password to the policy of the web app (`checkPassword`: the same sentence says what is wrong, and never the password), and
hashes it with bcrypt at 14 rounds. Then, in this order:

1. One transaction writes the hash, the time of the change and one audit row (`admin_password_reset`: no address, no user agent, no detail).
2. Every session of the admin ends, the access and the refresh half (`revokeAllSessions`).
3. The login counters are cleared: the email's global one and, for each `--address`, the one of its network (an IPv6 address stands for its
   /64) and the one of its pair with the email. Nothing is scanned for (`SCAN` is not allowed to the Redis user): a client address that is
   not given keeps its counter, which ends by its own TTL within the hour.

Redis is opened **first**: a Redis that cannot be reached stops the run while nothing has changed. A Redis that fails after the commit says
that the password is reset and to run the command again (a second run ends whatever the first left). The command connects as the **app role**
(`DATABASE_URL`, or `DATABASE_URL_TEST` with `--test`): it changes rows and never the schema. No output holds the password, the Redis password
or a key.

## Tests and gates

```bash
yarn lint:check && yarn typecheck
yarn test:cov        # 100% statements, branches, functions and lines, plus the coverage audit
```

`test/unit` needs no database. `test/integration` runs against `qpanel_test` (`DATABASE_MIGRATOR_URL_TEST` from `.env`,
`DATABASE_URL_TEST` from the workspace `.env.shared`): it reverts and replays every migration, then proves each constraint,
foreign-key rule, trigger and privilege with a statement that must succeed or fail, and runs `master-key rewrap` and `retire`
over secrets that `qpanel-common` encrypted under rings of random keys made by the test. Never point those variables at another
database. `test/integration/package.test.mts` runs `npm pack` (which builds `dist/`), installs the tarball under a `node_modules` folder and
runs the installed bin's `migrate status|up|down` against `qpanel_test`, then compares the schema it left with the committed snapshot; it
needs `npm`, `yarn` and `tar` on the PATH. The Keygrip tests (`test/integration/keygrip.test.mts`) also need the Redis variables of the workspace's shared env
layer, as `qpanel_dev`: `test/support/redis.mts` refuses any other user, works under `qpanel_dev:test:<run id>:` and deletes only
the keys it saw (the ACL has no `SCAN`). `yarn test:mutation` (Stryker, break at 100) is run by CI on a `v*` tag only, never by hand. CI runs
4 Stryker workers, each on a database of its own, and then checks that no mutant was killed by the infrastructure
(docs/traps.md, "Running the tests").

The git hooks (`.githooks/`, armed by `yarn install`) run no test (owner, 2026-12-22): `pre-commit` runs the secret guard and
lint of the staged files, `pre-push` lint and typecheck. `.github/workflows/gates.yml` runs those again, semgrep and trivy, on a pull request, on `main`
and on a tag. On a pull request alone (parent ADR-096) it runs the tests with 100% coverage and proves `sql/bootstrap.sql` and
`redis/bootstrap-acl.sh` against PostgreSQL 19.0 and a Redis cluster. A `v*` tag adds the mutation score of 100 and Qodana
(parent ADR-057); there is no local Qodana gate.
CI runs on `runner4`, the owner's dedicated CI server, a Dependabot pull request included.

A change that only adds or edits Markdown runs no gate and no CodeQL analysis in CI, and lint alone in `pre-push` (workspace
ADR-085, `.githooks/docs-only.sh`). A `*.md` under `src/`, `test/`, `migrations/`, `sql/` or `redis/`, a new root `README*` or
`LICENSE*`, and anything in doubt runs every gate.

## Security

Report a vulnerability in private: see [`SECURITY.md`](./SECURITY.md).

## License

AGPL-3.0-or-later (parent ADR-047): the full text is in [`LICENSE`](./LICENSE).
