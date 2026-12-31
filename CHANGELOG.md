# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

What "notable" means for a published package: an entry earns a place here if it changes what an installed copy does or holds: the `bin`, a command and its arguments, the files in the tarball, a migration, `sql/bootstrap.sql`, `redis/bootstrap-acl.sh`. Repo plumbing that never reaches the tarball (`files` is `["dist", "sql", "redis", "CHANGELOG.md"]`; npm adds `package.json`, `README.md` and `LICENSE` on its own) is recorded under the release it landed in, marked as shipping no change to the package.

A new migration is a change to every service that installs the package: it reaches a service's CI only after a release and a range bump, like `@axiumine/qpanel-common`.

## [Unreleased]

## [0.34.0] - 2026-12-31

### Added

- Migration `20261231120000-db-engine-neo4j-qdrant`: the enum `db_engine` gains `neo4j` and `qdrant`. Going back refuses while a
  database instance runs one of them.

## [0.33.0] - 2026-12-31

### Added

- Migration `20261231000000-server-cpu-network-cards-and-models`: `server.model`; `server.cpu_kind` (`virtual` or `physical`),
  `cpu_model`, `cpu_cores` and `cpu_threads` (a physical CPU has its sockets in `cpu_count`, its cores and its threads);
  `server_disk.model`, `nvme_gen` (NVMe disks) and `sata_speed_mbps` (SATA disks); the table `server_network_card` (ports, speed in
  Mbit/s, model). Every item is optional.

### Security

- Development tooling only: `tar` (under `node-gyp`) is held on 8.2.1 or later (CVE-2026-161970) and `minimatch`
  is locked at 11.0.31 (CVE-2026-162207). No change to the package.

## [0.32.1] - 2026-12-30

### Changed

- `engines.node` is `^26.15.1` (was `^26.13.1`): 26.15.0 is a security release of Node, with HTTP/2 and TLS fixes, and 26.15.1 follows it.
- CI proves `sql/bootstrap.sql` and the migrations on PostgreSQL 19.0, the servers' version (was 18.7). No change to the
  package.

### Fixed

- `sql/bootstrap.sql` keeps the password of a role that already has one when a run passes `migrator_password`, `app_password` or
  `backup_password`, and says so. It replaced the password, although it promised that a rerun never does.

## [0.32.0] - 2026-12-28

### Added

- Migration `20261228000000-lan-domains`: `domain.kind` (`public` or `lan`, existing rows `public`). A LAN website has no registrar,
  expiry date, price, invoicing or auto renewal, and its client is optional; a public domain keeps every rule it had. Going back
  refuses while a LAN website exists.

## [0.31.0] - 2026-12-27

### Added

- Migration `20261227050000-create-server-system-user`: the table `server_system_user`, the accounts of a server's operating system, each
  with an optional shell, note and password.

### Removed

- Migration `20261227060000-drop-ssh-user-account`: `ssh_user.shell`, `ssh_user.notes` and `ssh_user.id_password_secret`.
  It refuses while an SSH user holds any of them.

## [0.30.0] - 2026-12-27

### Added

- Migration `20261227040000-ssh-user-account`: the columns `ssh_user.shell`, `ssh_user.notes` and
  `ssh_user.id_password_secret`, the account's password, all nullable.

## [0.29.0] - 2026-12-27

### Changed

- Migration `20261227030000-svg-logos`: a registrar's icon, a datacenter provider's logo and an ISO image's picture may be
  `image/svg+xml` too. Reverting it drops the SVG ones.
- The tests cover `src/bin.mts` and `scripts/mutation-infra-check.mjs`, and the mutation gate mutates `bin.mts`: coverage
  exempts no file. Ships no change to what the package does.
- The coverage gate counts `scripts/coverage-audit.mjs`, which has tests of its own. Ships no change to what the package does.

## [0.28.0] - 2026-12-27

### Added

- Migration `20261227020000-app-database-user-auth-database`: the column `app_database_user.auth_database`, the database an
  application database user authenticates against (MongoDB's `authSource`), nullable.

## [0.27.0] - 2026-12-26

### Added

- Migration `20261227010000-server-reverse-dns`: the table `server_reverse_dns`, the reverse DNS name of a server's public
  address, one per address at most. A name goes when its address leaves the server's public lists.

## [0.26.0] - 2026-12-26

### Added

- Migration `20261227000000-server-raid-groups`: the table `server_raid_group`, any number of RAID groups per server, each
  hardware or software, at a level. `server_disk` gains `id_raid_group`, and its `position` counts within the group, or among
  the disks that are in none.

## [0.25.0] - 2026-12-26

### Added

- Migration `20261226235900-server-gpus`: the table `gpu`, the GPU models by name, and `server_gpu`, the models a server has
  and how many of each.

## [0.24.0] - 2026-12-26

### Added

- Migration `20261226235000-server-monthly-price-currency`: `server` gains `monthly_price_currency`, `eur` (the default), `usd`,
  `gbp` or `chf`.

## [0.23.0] - 2026-12-26

### Added

- Migration `20261226230000-server-renewal-date`: `server` gains an optional `renewal_date`, the day its renewals count from.

## [0.22.0] - 2026-12-26

### Changed

- Migration `20261226210000-server-public-ipv6-prefix`: an entry of `server.public_ipv6` may carry a prefix length, such as
  `2001:db8::/64`. The other address lists keep single hosts.

## [0.21.0] - 2026-12-26

### Added

- Migration `20261226200000-create-page-note`: the table `page_note`, one note per page of the panel, named by the page's path.

## [0.20.0] - 2026-12-26

### Added

- Migration `20261226180000-datacenter-detail-map-view`: the table `datacenter_detail_map_view`, the centre and zoom level the
  map of one datacenter was left at. A trigger drops the row when the datacenter's coordinates change.

## [0.19.1] - 2026-12-26

### Changed

- The same package as 0.19.0, which was never published: its release run failed in the mutation gate. The fix is in the
  repository's own tests and CI (the gate now runs four workers, each on a database of its own) and ships no change to the package.

## [0.19.0] - 2026-12-26

### Added

- Migration `datacenter-provider-logo-color`: `datacenter_provider` gains an optional logo (PNG, JPEG or WebP of at most
  128 KB) and an optional colour (`#rrggbb`, lower case). A service that takes `@axiumine/qpanel-common` `^0.25.0` needs it:
  run the migration before the service starts. Reverting it drops the logos and colours.

## [0.18.0] - 2026-12-26

### Added

- Migration `datacenter-providers`: the table `datacenter_provider` holds the providers of the datacenters (a name unique
  ignoring case, an optional `http(s)` website, user name and password, the password a `secret` row deleted with its provider).
  `datacenter` loses the free text `provider` and gains `id_datacenter_provider`; every text a datacenter had becomes a provider,
  and a provider a datacenter names cannot be deleted. A service that takes `@axiumine/qpanel-common` `^0.24.0` needs it: run the
  migration before the service starts. Reverting it writes each provider's name back and drops the table, with the websites,
  user names and passwords it held.

### Changed

- `@axiumine/qpanel-common` `^0.24.0` (was `^0.18.1`): `master-key rewrap` knows the purpose of a provider's password and re-wraps
  it; an older library refuses a purpose it does not know.

## [0.17.0] - 2026-12-24

### Added

- Migration `db-instance-node-server`: a `db_instance_node` names the server it runs on (`id_server`), and what it listens on moves
  to the new table `db_instance_node_address`, a list in order of an optional host and an optional port; `host` and `port` leave
  `db_instance_node`. The host and port of every node written before become its first address. A server that a node runs on cannot
  be deleted. A service that takes `@axiumine/qpanel-common` `^0.23.0` needs it: run the migration before the service starts.

## [0.16.0] - 2026-12-23

### Added

- Migration `datacenter-geo-region`: `datacenter` gains `geo_region`, `latitude` and `longitude`, the place of a datacenter in the
  world, set together or not at all. A datacenter now needs `region` or `geo_region`: the rule is `NOT VALID`, so a row that has
  neither stays as it is until it is next saved, and that save must give one. The table `datacenter_map_view` holds the centre and
  zoom level the datacenter map was left at, one row at most. A service that takes `@axiumine/qpanel-common` `^0.21.0` needs it:
  run the migration before the service starts. Reverting it drops the three columns and the table, and what they held.

## [0.15.0] - 2026-12-23

Released by pushing the tag `v0.15.0`.

### Added

- Migration `server-hardware-and-iso-images`: `server` gains the optional `cpu_count`, `ram_gb`, `monthly_price_cents`,
  `renewal_months` (1, 2, 4, 6, 12, 24, 36 or 48) and `id_iso_image`; the new tables `server_disk` (a server's disks, in
  order) and `iso_image` (names and pictures a server can point to). Reverting it drops them and what they hold.

## [0.14.0] - 2026-12-23

Released by pushing the tag `v0.14.0`.

### Added

- Migration `server-ip-addresses`: `server` gains `public_ipv4`, `public_ipv6`, `private_ipv4`, `private_ipv6` and
  `floating_ips`, `inet[]` lists, empty by default, of 32 addresses each at most, each entry one host (of the column's family;
  `floating_ips` takes both). A service that reads them needs
  this migration: run it before the service starts.

## [0.13.0] - 2026-12-22

### Added

- Migration `create-email-change`: the table `email_change` holds the pending change of the admin's email, which the services
  kept in Redis until now, where whoever could write could invent one and move the admin's address. One row at most (the primary
  key is the admin's id), so a new request replaces the older one. It holds the SHA-256 of the mailed token, never the token. A
  service that takes `@axiumine/qpanel-common` `^0.19.0` needs it: run the migration before the service starts. Reverting it drops
  the table, and with it a link that is still pending.

## [0.12.1] - 2026-12-22

The first published 0.12: everything under 0.12.0 below is in it. The only change since is a test, and ships no change to
`dist/`: the refusal of a lock that is already there is now checked to carry its cause.

## [0.12.0] - 2026-12-22

**Never published**: the release run failed the mutation gate on one mutant.

Needs `@axiumine/qpanel-common` `^0.18.1`.

### Added

- Migration `service-url-version-repository`: `service` gains three optional columns. `url` is an `http` or `https` address
  with no user name or password, `version` is 1 to 100 characters with no control character, and `repository_url` is an
  `http`, `https` or `ssh` address (a user name is allowed for `ssh`, a password never) or `git@host:path`. An address has at
  most 2048 characters. Reverting it drops the three columns and what they hold.

### Changed

- Repo plumbing, **ships no change to the installed package's behaviour**: the CodeQL actions of the workflows are on 4.39.7; the git hooks
  run no test, CI runs the tests with coverage on a pull request and on `main`, and mutation testing on a `v*` tag only.

### Fixed

- `master-key retire` could write over a key that `master-key add-version` had added while `retire` was waiting for the
  database, and two `add-version` runs could do the same to each other: the key was gone and the secrets wrapped under it
  could not be opened. Both now hold `<file>.lock` from the read of the key file to its rename. A lock left by a killed
  command is refused, never removed: README, "The master key file".

## [0.11.0] - 2026-12-21

Needs `@axiumine/qpanel-common` `^0.17.3`.

### Added

- Migrations: `ssh_address` (other addresses of a server, at most eight), `ssh_host_key`, `ssh_identity` and
  `ssh_user_identity` (a key many users share), `gssapi-with-mic` and `hostbased` in `ssh_login.methods`, `service_credential`
  (enum `service_credential_kind`) and `domain_reminder`. Reverting `ssh_identity` or `service_credential` deletes their rows
  and so their secrets; reverting the two new methods refuses while a way uses one.
- `master-key status [--test] --path <file>`: the versions of the file, the secrets on each and how many wait for a `rewrap`;
  read only, exit `1` when a secret is on a version the file does not have.
- `keygrip status` (version, fingerprint, number of keys and the version each watching service holds), `keygrip undo` (the
  previous key signs again, the newer one still verifies) and `keygrip rewrap` (a new `KEYGRIP_KEK`, from `KEYGRIP_KEK_NEW`).
  Safe orders for running services: README, "The Keygrip key set".

### Changed

- The `keygrip` commands that write the set are a compare-and-set on its version, and the record has a new field, `issued`
  (the highest key number ever given). They say that a watching service reloads by itself instead of asking for restarts.

### Fixed

- The release workflow passes the two Infisical settings to the gates it calls: without them the `qodana` job of a tag run
  failed, and nothing was published.
- The CI job makes the passwords of its throwaway datastores at run time instead of spelling them in `gates.yml`.
- A failed `qodana` job names the rule, severity, file and line of each finding, never what it found.

- `sql/bootstrap.sql` sets the app role's connection limit at every run, not only when it creates the role: **400 for `env=test`**, 40 for
  the others. A rerun brings an older environment, or a limit changed by hand, back to that figure. The test database serves the Stryker
  workers of every suite at once (workspace ADR-026); production keeps 40. A new `qpanel_test` role is created at 40 and raised to 400 in the same run.
- Repo plumbing, **ships no change to the installed package's behaviour**: the local Qodana gate is gone from `pre-commit` and `pre-push`,
  with `qodana.sh` and `.githooks/gate-env.mjs`, the Infisical reader the gates used (and the dev dependency `@infisical/sdk`). The hooks and
  the tests no longer ask Infisical for anything; the commands still do, as the README says. Qodana runs once per release in CI (parent ADR-057).
- `@node-rs/bcrypt` is `^2.0.0`. New hashes are the same `$2b$` strings at 14 rounds, and a hash written by 1.x still verifies (a test holds one).

## [0.10.1] - 2026-12-15

### Fixed

- `package.json`: `bin` is the bare path (`"bin": "dist/src/bin.mjs"`), the form Yarn writes back at every install. 0.10.0 had an object, which
  a fresh install in CI turned into the string, so the manifest test failed there and nowhere else. The command is still `qpanel-db-setup`:
  npm derives it from the package name, and the test checks that name.
- **0.10.0 was tagged and never published**: its Release stopped at that test. The tag stays, as the dead tags of `qpanel-common` do;
  0.10.1 carries everything 0.10.0 announces below.

## [0.10.0] - 2026-12-14 (tagged, never published: see 0.10.1)

### Added

- **`qpanel-db-setup admin reset-password [--test] [--address <ip>]...`** (Phase 21): the way out of a forgotten password or a lock-out. The new
  password is the first line of standard input (never an argument or a variable; a terminal is refused; at most 1024 characters, UTF-8 only),
  held to the policy of the web app, hashed with bcrypt at 14 rounds (the new dependency `@node-rs/bcrypt`, the one the services use) and
  written in one transaction with an `admin_password_reset` audit row. Then every session of the admin ends and the login counters are
  cleared: the email's, and for each `--address` its network's and its pair's. Redis is opened first, so that a Redis that is down stops the run
  before anything changed; a Redis that fails after the commit says so, and the command is run again.
- **`qpanel-db-setup session-key public`**: prints `SESSION_VERIFY_KEY`, the public key of `SESSION_SIGNING_KEY` (parent ADR-053), for the
  services that only read sessions.
- Needs `@axiumine/qpanel-common` 0.16.0, which signs the sessions and counts the logins as ADR-049 and ADR-053 say.

⚠️ A new migration, and `sql/bootstrap.sql` and `redis/bootstrap-acl.sh` change what they create: rerun both per environment (each is safe to
rerun). A service takes the release by a range bump (`^0.10.0`).

### Fixed

- **The command line no longer quotes a stray argument.** `up postgresql://user:password@host/db` printed the URL, password included,
  in the refusal (`"up" takes no argument, got "…"`), before any secret was known to blank out. Every refusal of the parser now names the
  position of the word (`at word 2`) and never the word: an unknown command, action or option, an argument where none is wanted, a key version
  that is not a number, a migration name that is not valid. Node's own option errors are replaced by one fixed message.
- **A password written the way the URL parser rewrites it is redacted.** `secretsOf` listed the parsed and the decoded password, not the one
  as typed, so a driver message that quoted `postgresql://u:a %41@host/x` as `password a %41 refused` was printed in the clear. The
  password as typed (between the first `:` of the user info and the last `@` of the authority) is blanked too.

### Changed

- **Redis ACL user without transactions and scripting.** `redis/bootstrap-acl.sh`, `docs/redis.md` and both setup guides no longer grant
  `+@transaction` and `+@scripting` (nor the deny rules for `FUNCTION`, `FCALL` and `SCRIPT`, which are moot without them): qPanel sends no
  `MULTI`, `WATCH` or `EVAL` (checked in `qpanel-common`, the four services and the `@axiumine/koa-utils` modules they import), and one endless
  Lua script blocks a node of the shared cluster for every project. CI now proves that `EVAL`, `MULTI` and `WATCH` are refused. Rerun the
  script per environment to take the two categories back from an existing user.
- **The password hash no longer goes on a command line.** The script sends `ACL SETUSER` to `redis-cli` over standard input; the manual
  setup does the same through an `all_nodes_stdin` helper, and verifies as the new user with `REDISCLI_AUTH`, not `--pass`.
  `docs/postgres.md` sends `bootstrap.sql` into a `mktemp -d` directory only `postgres` can enter, not to a fixed path in `/tmp`.
- **The app role no longer holds `TEMPORARY`.** `sql/bootstrap.sql` grants it `CONNECT` and revokes `TEMPORARY` (a rerun takes it back from an
  existing database); CI checks it. `docs/postgres.md` gains "Keep the roles to their own database": one `pg_hba` rule per qPanel database and a
  `reject` for the `qpanel_` roles anywhere else.
- `package.json`: `bin` is an object (`qpanel-db-setup`), the `upload` script is gone, `packageManager` carries its `+sha512`, and
  there is no `postinstall`: a public package runs nothing when it is installed. The hooks are armed by the workspace's
  `scripts/bootstrap.sh`, or by `yarn hooks:install`.

### Added

- **Migration `20261214000100-audit-secret-changes`** (S-24): every secret that is created, replaced or removed leaves a row in
  `audit_event`: `secret_created`, `secret_replaced`, `secret_removed`, the secret's id as the entity and `{ purpose }` as the detail,
  never a value or a key. Triggers on `secret`, so the row is written wherever the change comes from: a service's create or
  replace, a delete of an owner that takes its secret with it (an account, a key, a login, an instance that cascades), a script. A
  value is replaced when the ciphertext, the IV or the tag changes: `master-key rewrap` changes none of them and writes no row of
  this kind (it writes `master_key_rewrapped`). The address and the `User-Agent` stay empty: the database does not know the caller.
  `down` drops the three triggers and the function.
- **Migration `20261214000000-registrar-website-url-scheme`**: `registrar_website_url_scheme` allows only an `http` or `https` address (any
  case, something after `//`) or `NULL` in `registrar.website_url`, which the web app renders as a link. `down` drops it.

## [0.9.0] - 2026-12-06

First release as the **public** package `@axiumine/qpanel-db-setup` (parent ADR-048). Up to 0.8.0 it was the private
`@thedoctorweb_agency/qpanel-db-setup`; the entries below name it as it was then.

### Changed

- ⚠️ **The package is renamed and public.** A service replaces `@thedoctorweb_agency/qpanel-db-setup` with
  `@axiumine/qpanel-db-setup` in its `package.json` dev dependency and in every path under `node_modules`; it needs no npm token
  for it any more. `publishConfig.access` is `public`.
- The `bin`, the commands, the migrations, `sql/bootstrap.sql` and the files in the tarball are those of 0.8.0.

## [0.8.0] - 2026-12-04

Released as the tag `v0.8.0`.

### Changed

- The shared library is the public `@axiumine/qpanel-common` `^0.11.0`, no longer the private
  `@thedoctorweb_agency/qpanel-common` (parent ADR-045). Same code; no migration.
- `sql/bootstrap.sql` names no host, subnet or machine any more: its closing hint shows `<postgres-host>`, and its `pg_hba` step
  covers a Patroni cluster and a plain server alike. `redis/bootstrap-acl.sh` and `env.example` lose their machine-specific
  wording the same way. Nothing the script creates changes.

## [0.7.0] - 2026-12-01

Released as the tag `v0.7.0`.

### Added

- Migration `20261201000000-ssh-login-per-way` (parent ADR-043): table `ssh_login`, a way to log in of an SSH user with its own
  password, one-time code secret and notes. It is filled from `ssh_user`, which loses `logins`, `id_password_secret`,
  `id_otp_secret` and `notes`. The password goes to the first way that asks a password, the one-time code secret to the first with
  `keyboard-interactive` (each to the first way when none does), the notes to the first way; no `secret` row is touched. Reverting
  it refuses while a user keeps two passwords or two one-time code secrets.

### Changed

- Takes `qpanel-common` 0.10.0, whose `Database` type has the new table.
- A run with `--test` asks Infisical for the one `*_TEST` URL it reads when that has no value (README, "Infisical"; ADR-041).
- The gates take a test setting or `QODANA_TOKEN` that no env file holds from Infisical. No change to the package.

## [0.6.0] - 2026-12-01

Released as the tag `v0.6.0`. It carries the same migrations as 0.5.0.

### Added

- With the `INFISICAL_*` settings, `migrate`, `keygrip` and `master-key rewrap` / `retire` fill the variables they read and
  that are unset from a self-hosted Infisical (README, "Infisical"; ADR-040). Never for a run with `--test`.

### Changed

- Takes `qpanel-common` 0.9.0, which carries the Infisical client.

## [0.5.0] - 2026-11-30

Released as the tag `v0.5.0`. It carries every migration up to `20261130200000-create-server-ssh-access`.

### Added

- **The migration `20261130200000-create-server-ssh-access`** (parent ADR-039). `qpanel.ssh_access`: the address of a
  server's SSH daemon, one row per server at most (`host`, `port` 22 by default, `knock_sequence` and
  `knock_close_sequence` as `<port>/<tcp|udp>` lists of at most 16, `knock_delay_ms`, `knock_open_seconds`, `id_jump_user`:
  the SSH user of another server it is reached through, which then cannot be deleted, nor can their server).
  `qpanel.ssh_user`: accounts of a server, the name unique there, with `logins` (1 to 8 ways to log in, each a chain of at
  most 4 of `publickey`, `password`, `keyboard-interactive`) and optional password and one-time secrets.
  `qpanel.ssh_key`: keys of a user (`qpanel.ssh_key_kind`: `key`, `security_key`, `certificate`) with optional private key,
  passphrase and PIN secrets. Deleting a server deletes all three and their secrets. Existing data is untouched; `down`
  drops the tables, their functions and the enum. A database with this migration is one `qpanel-common` 0.8.0's `Database`
  type describes.

### Changed

- Takes `qpanel-common` 0.8.0, so `master-key rewrap` re-wraps the SSH secrets: an older release refuses their purposes.

## [0.4.0] - 2026-11-30

Released as the tag `v0.4.0`. It carries every migration up to `20261130120000-create-server`.

### Added

- **The migration `20261130120000-create-server`.** The table `qpanel.server`: a machine of a datacenter, with a `name`
  (`qpanel.citext`, unique within its datacenter) and optional `notes`; a datacenter that has a server cannot be deleted.
- `qpanel.service` gains `id_server` (optional; a server a service runs on cannot be deleted) and `host` (optional:
  `localhost`, an IPv4 or an IPv6 address without a netmask, and only with a server: the check constraints
  `service_host_address` and `service_host_needs_server`). The unique index `service_id_server_host_port_unique` allows one
  service per server, host and port when all three are set; it compares the host as `inet` and reads `localhost` as
  `127.0.0.1`. Existing services get neither value. `down` drops the columns and the table. A database with this migration is
  one `qpanel-common` 0.7.0's `Database` type describes (`ServerTable`, `ServiceTable.idServer`, `ServiceTable.host`); older
  services never name them and are unaffected.
- A subdomain label may be `@` (the domain itself), one per domain: the schema already allowed it, and the tests now prove it.

## [0.3.0] - 2026-11-30

Released as the tag `v0.3.0`. It carries every migration up to `20261130000000-db-instance-environments`.

### Added

- `sql/bootstrap.sql` creates a third role per environment, `qpanel_<env>_backup`, for dumps: `SELECT` on every table and sequence of
  schema `qpanel`, existing ones and those later migrations create, and nothing else (no write, no DDL, no temporary table, at most 3
  connections). Run the script again on an existing environment: it asks for the new role's password only.
- The variable `backup_password`, optional: a run that passes `migrator_password` or `app_password` is not asked for it and leaves the
  new role without a password. A service's CI needs no change.

### Changed

- **Breaking for a service: the migration `20261130000000-db-instance-environments`** replaces `db_instance.environment`
  (`qpanel.environment`, NULL for an instance shared by every environment) with `db_instance.environments text[] NOT NULL`, the
  environments the instance serves (parent ADR-033). The table's check constraints require at least one value, only `development`,
  `testing`, `staging` and `production`, no value twice, no NULL element and a list of one dimension. There is no default: whoever
  inserts a row names its environments. An existing shared instance gets all four, any other the one it had, and no row's
  `updated_at` moves. `down` goes back to one value: an instance with exactly one environment keeps it, one with several becomes
  NULL (shared). A database with this migration is one `qpanel-common` 0.6.0's `Database` type describes
  (`DbInstanceTable.environments`); a service that still names the old column fails against it. `subdomain.environment` is unchanged.
- `@thedoctorweb_agency/qpanel-common` stays `^0.2.0`: nothing here reads the table.
- Repo plumbing, **ships no change to the installed package's behaviour**: in a linked git worktree without its own env file, the hooks, `qodana.sh` and the tests read the main working tree's (ADR-029); the commit hook's secret guard also refuses a literal password or URL of the backup role (ADR-030).
- Repo plumbing, **ships no change to the installed package's behaviour**: a pushed tag `v<version>` publishes it (`.github/workflows/release.yml`: the gates, a self-hosted pack job, one GitHub-hosted publish job with npm trusted publishing) and `gates.yml` can be called as a workflow.
- Repo plumbing, **ships no change to the installed package's behaviour**: the commit hook's secret guard refuses a master key ring (by name and by content) and an age identity, and reads every staged file: a name git quotes, a link replaced by a file, a large file and a line with a NUL or a non-UTF-8 byte are scanned, and a `git diff` that fails refuses the commit.

### Fixed

- `redis/bootstrap-acl.sh`: a node that cannot be reached is reported and the nodes after it are still done. Before, the script ended at that node with no message, leaving the later nodes without the user or with its old password. A probe that never reaches its node no longer counts as a refusal.

## [0.2.0] - 2026-11-28

Released as the tag `v0.2.0`. It carries every migration up to `20261128000000-secret-value-changed-at`.

### Added

- **The migration `20261128000000-secret-value-changed-at`: `secret.value_changed_at timestamptz NOT NULL DEFAULT now()`**, when the **value** of a secret last changed. `updated_at` cannot answer "secrets older than 12 months": the trigger `secret_set_updated_at` bumps it on every update, and `master-key rewrap` updates every row, so a re-wrap would reset the age of every secret. A service writes the new column when it creates or replaces a password; **`master-key rewrap` never does** (it still writes only `wrapped_dek`, `key_version` and `rotated_at`, which `test/integration/masterKey.test.mts` now proves: after a run every secret keeps its `value_changed_at` while the re-wrapped ones get a later `updated_at`). Existing rows are backfilled with `updated_at`, the latest moment their value can have changed. The backfill is an `UPDATE`, so the migration switches `secret_set_updated_at` off for that one statement and on again right after, inside its transaction: left on, it would have turned `updated_at` into the migration's own time on every row, destroying the date it copies. `down` drops the column. The app role keeps its table-wide grants, which cover a column added later. A database that has this release applied is one `qpanel-common` 0.3.0's `Database` type describes (`SecretTable.valueChangedAt`); older services never name the column and are unaffected.

### Changed

- Repo plumbing, **ships nothing of its own**: the committed schema snapshot gains the column, `migrations.test.mts` proves the backfill (the dates survive, `updated_at` is untouched, the trigger is armed again and still moves only `updated_at`) and `down`, and `schema.test.mts` proves the column's rules (required, defaults to `now()`, untouched by any other update, readable and writable by the app role).
- `@thedoctorweb_agency/qpanel-common` stays `^0.2.0`: nothing here reads the new column, and `rewrapSecrets` selects its columns by name.

## [0.1.0] - 2026-11-28

The first release, tagged `v0.1.0`. It carries every migration up to `20261127001800-billing-fields`.

### Added

- **The package.** `@thedoctorweb_agency/qpanel-db-setup` is a private npm package (ADR-022; licence `AGPL-3.0-or-later`, as `qpanel-common`, ADR-018), so a service's CI can build the real `qpanel_test` schema in a throwaway PostgreSQL 18.7: `sql/bootstrap.sql` as the container's superuser, then every migration as the test migrator. It ships compiled JavaScript (`dist/src/*.mjs` and `dist/migrations/*.mjs`: Node does not strip types under `node_modules`), `sql/bootstrap.sql`, `redis/bootstrap-acl.sh` and this changelog. The migrations keep the names they have in the repo, so a database migrated from the package and one migrated from a checkout are the same database.
- **The `qpanel-db-setup` bin** (`dist/src/bin.mjs`): `migrate up|down|status [--test]`, reading `DATABASE_MIGRATOR_URL` (`DATABASE_MIGRATOR_URL_TEST` with `--test`) exactly as the repo's `yarn migrate:*` do, plus `master-key mint|add-version|rewrap|retire` and `keygrip seed|rotate|retire`. It finds the migrations inside the installed package, not under the caller's working directory. `migrate up` and `up` are the same command: the repo's scripts keep the short spelling.

### Changed

- `@thedoctorweb_agency/qpanel-common` `^0.2.0` (was `^0.1.0`). Nothing used here changed in it: the master key ring, the secret cipher, `createDatabase`, the `Database` type and the Keygrip stores are the same.
- `create <name>` refuses to run from an installed copy (a folder under `node_modules`): a new `.mts` file there would be neither compiled nor loadable. Run it in a checkout.
- The usage text names the bin (`qpanel-db-setup <command>`) and lists the migration commands as `migrate up|down|status`.
- Repo plumbing, **ships nothing of its own**: `yarn build` (`tsc -p tsconfig.build.json`, then `chmod +x` on the bin) and `prepack`; `test/integration/package.test.mts` packs the tarball with `npm pack`, extracts it under a `node_modules` folder and runs the installed bin against `qpanel_test` (the exact file list, the manifest, `migrate status|up|down`, the schema it leaves against the committed snapshot).
