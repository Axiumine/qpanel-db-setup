# PostgreSQL: qPanel databases and roles

qPanel runs in four environments on one PostgreSQL server, written `<postgres-host>` below (the name your `DATABASE_*` URLs use; the same for every developer). Each has its own database and its own three login
roles, and nothing is shared between them. `sql/bootstrap.sql` creates one environment per run
(`-v env=dev`, `test`, `staging` or `prod`). This file says how to run it, how `pg_hba` admits the roles (Patroni or plain PostgreSQL),
how to check the result, which env lines to fill in, and how to create the tables with the migrations.

**Requirements:** a superuser on the server (`postgres`), `psql` on the machine you run it from, the
`citext` extension on the server (it ships with the Debian `postgresql` package), and PostgreSQL 18 or
later for the migrations (they use the built-in `uuidv7()`).

`bootstrap.sql` and every SQL and `psql` command below were run, for all four environments, on a local
PostgreSQL 16 with `psql` 19. Since then CI proves `bootstrap.sql` twice, and the migrations, on PostgreSQL
19.0, the version of the servers (`.github/workflows/gates.yml`). The `scp` / `ssh` lines were not run: they
depend on your server. The backup role came after that local run: CI is what proves it, and its lines here were
not run on a server.

## Contents

- [Environments](#environments)
- [Roles](#roles)
- [The PostgreSQL server](#the-postgresql-server)
- [1. Generate the passwords](#1-generate-the-passwords)
- [2. Run bootstrap.sql](#2-run-bootstrapsql)
- [3. Allow the roles in pg_hba](#3-allow-the-roles-in-pg_hba)
- [4. Verify](#4-verify)
- [5. Configure qPanel](#5-configure-qpanel)
- [6. Create the tables](#6-create-the-tables)
- [What each role can do](#what-each-role-can-do)
- [Operations](#operations)

## Environments

| | `dev` | `test` | `staging` | `prod` |
|---|---|---|---|---|
| What | the app while you develop it | the integration tests | the release, checked before production | production |
| Runs on | the developer's machine | the developer's machine | the staging machine | the production machine |
| Database | `qpanel_dev` | `qpanel_test` | `qpanel_staging` | `qpanel_prod` |
| Migrator role | `qpanel_dev_migrator` | `qpanel_test_migrator` | `qpanel_staging_migrator` | `qpanel_prod_migrator` |
| App role | `qpanel_dev_app` | `qpanel_test_app` | `qpanel_staging_app` | `qpanel_prod_app` |
| Backup role | `qpanel_dev_backup` | `qpanel_test_backup` | `qpanel_staging_backup` | `qpanel_prod_backup` |
| Create it | now | now | before the first staging deploy | before the first production deploy |

Every name ends with its environment on purpose. A `_dev` name in a production env file stands out at a
glance, and even if it slips through, it cannot connect: every role reaches only its own database.

CI does not use any of these. Each CI job starts a throwaway PostgreSQL in Docker and runs
`bootstrap.sql -v env=test` inside it.

## Roles

Each environment has the same three roles, with the environment in their name:

| Role | Used by | Can |
|---|---|---|
| `qpanel_<env>_migrator` | `qpanel-db-setup` only (migrations, key rotation) | owns its database and every object in it |
| `qpanel_<env>_app` | the four services | read and write rows only: no `CREATE`, `ALTER`, `DROP` |
| `qpanel_<env>_backup` | the nightly dump only (workspace `ops/backup`) | read every table and sequence: no write, no `CREATE` |

Every database holds a `qpanel` schema, which is each role's `search_path`; the `public` schema is closed.
The schema has the same name in every environment, so the same migrations run on all four.

The app role owns nothing on purpose: a migration can then make `audit_event` append-only by revoking
`UPDATE` and `DELETE` from it, and a bug in a service cannot change the schema. Never let a service
connect as a migrator.

The backup role exists so that the machine that makes the dumps holds no password that can change anything.
It reads every row, client data in clear and the stored secrets as ciphertext, so its password is still
looked after like the data itself.

## The PostgreSQL server

| Item | Value |
|---|---|
| Host | `<postgres-host>`, one name for the whole cluster |
| Port | `5432` |
| TLS | none, `sslmode=disable` (owner decision); SCRAM keeps passwords off the wire |
| Password hashing | `scram-sha-256` |
| High availability | with Patroni, `<postgres-host>` follows the leader and `pg_hba` lives in Patroni's configuration, not in a file you edit; a plain server has neither, and `pg_hba.conf` is a file (step 3 covers both) |
| Version | PostgreSQL 19 |

## 1. Generate the passwords

Steps 1 to 4 are the same for every environment. Set the environment once, in the shell you will use:

```bash
QENV=dev     # dev, test, staging or prod
```

Three random passwords, 64 hex characters each, so they need no escaping in a connection URL:

```bash
openssl rand -hex 32     # qpanel_<env>_migrator
openssl rand -hex 32     # qpanel_<env>_app
openssl rand -hex 32     # qpanel_<env>_backup
```

Save both in your password manager under the role's full name. Never reuse a password in another
environment. Step 2 asks for each one, and step 5 puts them in the env files.

## 2. Run bootstrap.sql

The script must run as a superuser. Choose one of the two ways.

**On the server** (no remote superuser login needed). From the workspace root. The script goes over standard input into a
directory that only `postgres` can enter, never to a fixed path in `/tmp`, where another user of the server could swap the file
before `psql` reads it and so run their own SQL as a superuser. (`psql -f -` would be simpler, but psql then reads its password
prompts from the same input.)

```bash
DIR=$(ssh root@<postgres-host> 'd=$(mktemp -d) && chown postgres "$d" && chmod 700 "$d" && cat > "$d/bootstrap.sql" && chown postgres "$d/bootstrap.sql" && echo "$d"' \
  < BEs/qpanel-db-setup/sql/bootstrap.sql)
ssh -t root@<postgres-host> "su - postgres -c 'psql -v env=$QENV -f $DIR/bootstrap.sql'; rm -r $DIR"
```

**From your machine**, if `postgres` may log in over the network:

```bash
psql "host=<postgres-host> port=5432 dbname=postgres user=postgres sslmode=disable" \
  -v env=$QENV -f BEs/qpanel-db-setup/sql/bootstrap.sql
```

psql asks for each password at a hidden prompt; paste the ones from step 1. For `dev`:

```
Choose the password for qpanel_dev_migrator (typed twice, hidden):
Enter new password for user "qpanel_dev_migrator":
Enter it again:
Choose the password for qpanel_dev_app (typed twice, hidden):
Enter new password for user "qpanel_dev_app":
Enter it again:
Choose the password for qpanel_dev_backup (typed twice, hidden):
Enter new password for user "qpanel_dev_backup":
Enter it again:
```

psql hashes each password with SCRAM on your side, so the server, its log and the shell history never
see the plaintext. The script then reports what exists, and prints what steps 3, 5 and 6 need:

```
       rolname       | login | superuser | conn_limit | has_password
---------------------+-------+-----------+------------+--------------
 qpanel_dev_app      | t     | f         |         40 | t
 qpanel_dev_backup   | t     | f         |          3 | t
 qpanel_dev_migrator | t     | f         |          5 | t

  datname   |        owner
------------+---------------------
 qpanel_dev | qpanel_dev_migrator

Next steps for dev (docs/postgres.md):

1. pg_hba is managed by Patroni, not by hand. The cluster already has
   host all all <lan-subnet> md5, which admits the three roles: nothing to add unless a machine
   that connects as one of them is outside that range (docs/postgres.md, step 3).

2. Put the passwords you just chose into these lines:

   workspace root .env.shared:
      DATABASE_URL=postgresql://qpanel_dev_app:<password>@<postgres-host>:5432/qpanel_dev?sslmode=disable
   BEs/qpanel-db-setup/.env (never in .env.shared):
      DATABASE_MIGRATOR_URL=postgresql://qpanel_dev_migrator:<password>@<postgres-host>:5432/qpanel_dev?sslmode=disable
   the settings file of the machine that makes the dumps (workspace ops/backup/README.md), if there is one:
      DATABASE_BACKUP_URL=postgresql://qpanel_dev_backup:<password>@<postgres-host>:5432/qpanel_dev?sslmode=disable

3. Create the tables, from BEs/qpanel-db-setup (docs/postgres.md, step 6):
      yarn migrate:up
```

The first hint speaks of Patroni and a LAN rule: they are the hint of the cluster the script was written for. Step 3 says what applies to yours, Patroni or plain.

`has_password` must be `t` for the three roles. If the two passwords you typed for one differ, the script stops
with `Passwords didn't match.`: run it again, and it asks only for the roles that still have no password.

The script is safe to rerun at any time: it creates only what is missing and never changes an existing
password. It refuses to continue if the database already exists with another owner.

**An environment made before the backup role existed:** run the script again, as above. It creates the role, asks
for its password only, and grants it the tables that are already there.

**Without a terminal** (a throwaway database in CI) pass the passwords as variables: `-v migrator_password=…`,
`-v app_password=…` and, if the job dumps the database, `-v backup_password=…`. A run that passes either of the
first two is never asked for the third; without it the backup role has no password and cannot log in with one. A variable is used
only for a role that has no password yet: for one that has, the script keeps it and says so. To change a password, use `\password`.

## 3. Allow the roles in pg_hba

Who owns `pg_hba` depends on how the server runs. Find out first, because the two setups are handled differently:

| Setup | Who owns `pg_hba` | To change it |
|---|---|---|
| **Patroni cluster** | Patroni writes `pg_hba.conf` itself from the `postgresql.pg_hba` key of its dynamic configuration, shared by every node. A line added to the file by hand is erased the next time Patroni rewrites it (a restart, a switchover, a configuration change) | `patronictl edit-config`, never the file; Patroni reloads the nodes itself |
| **Plain PostgreSQL** (one server, no Patroni) | the file `pg_hba.conf` (its path: `SHOW hba_file;`) | edit it as `postgres`, then `SELECT pg_reload_conf();` |

Either way you need one rule that admits the qPanel roles from the machines that connect. A broad rule for the LAN is
enough for all four environments:

```
host all all <lan-subnet> md5
```

If the server already carries it (the usual case on a shared cluster), **the four environments need no new line**. An
`md5` entry does not force the old hash: for a role whose password is stored as a SCRAM verifier, which is what
`bootstrap.sql` makes (psql hashes it with SCRAM before it leaves your machine), PostgreSQL runs SCRAM for an `md5`
line. The password still never crosses the wire in plaintext. On a plain server that has no such rule, add it to
`pg_hba.conf` as described under "Add a narrower rule" below, with the subnet of your machines.

Check, on a node and as `postgres`, that a rule admits your machines and that the roles hold SCRAM verifiers:

```sql
SELECT line_number, database, user_name, address, netmask, auth_method, error
FROM pg_hba_file_rules
WHERE error IS NOT NULL OR address = '<lan-subnet-address>';

SELECT rolname, left(rolpassword, 14) AS verifier
FROM pg_authid WHERE rolname LIKE 'qpanel\_%' ORDER BY 1;
```

The first query returns the LAN rule and no row with an `error`. The second returns `SCRAM-SHA-256$` for every role.
On Patroni you can also read the rules from the configuration: `patronictl show-config | grep -A20 pg_hba`.

### Add a narrower rule

Needed **only if** an environment runs on a machine outside `<lan-subnet>` (staging and production, if they live
elsewhere), or if a plain server has no broad rule. The lines to add, **above** any broader rule that would match first:

```
host  qpanel_staging  qpanel_staging_migrator,qpanel_staging_app  <staging machine>/32  scram-sha-256
host  qpanel_staging  qpanel_staging_backup                       <backup machine>/32   scram-sha-256
```

The second line is for the machine that makes the dumps, if it is outside the range too.

**Patroni**: edit the configuration (it opens an editor, and asks to confirm the diff before it applies it to every
node):

```bash
patronictl edit-config
```

Under `postgresql: pg_hba:` add the lines, in the same list as the existing rules. Patroni reloads the nodes itself; no
`pg_reload_conf()` is needed.

**Plain PostgreSQL**: add the lines to `pg_hba.conf` (`SHOW hba_file;`), then reload:

```sql
SELECT pg_reload_conf();
```

Run the two queries above on each node afterwards.

### Keep the roles to their own database

Roles belong to the whole server, and PostgreSQL lets `PUBLIC` connect to every database unless it is revoked. `bootstrap.sql` revokes
it on `qpanel_<env>` only, so with the broad rule above a qPanel role that leaks (an env file, a backup host) can still open a session
on every other project's database on the shared server and try whatever those databases leave to `PUBLIC`. Close that in `pg_hba`, one
rule per qPanel database and then one that refuses these roles everywhere else, **above** the broad rule (the first line that matches wins):

```
host  qpanel_dev      qpanel_dev_migrator,qpanel_dev_app,qpanel_dev_backup           <lan-subnet>  scram-sha-256
host  qpanel_test     qpanel_test_migrator,qpanel_test_app,qpanel_test_backup        <lan-subnet>  scram-sha-256
host  qpanel_staging  qpanel_staging_migrator,qpanel_staging_app,qpanel_staging_backup  <lan-subnet>  scram-sha-256
host  qpanel_prod     qpanel_prod_migrator,qpanel_prod_app,qpanel_prod_backup        <lan-subnet>  scram-sha-256
host  all             /^qpanel_                                                      all           reject
```

Keep only the environments that exist, and the narrower addresses of the previous section where an environment is elsewhere. A role name that
starts with `/` is a regular expression (PostgreSQL 16 or later; the servers run 19). Apply the lines as in the previous section
(`patronictl edit-config` on Patroni, `pg_reload_conf()` on a plain server), then check that the rules have no `error` (the first query of
the previous check) and that a role is refused outside its database:

```bash
PGPASSWORD=$APP_PW psql "host=<postgres-host> dbname=postgres user=qpanel_${QENV}_app sslmode=disable" -X -c 'SELECT 1'
# psql: error: connection to server ... failed: FATAL:  pg_hba.conf rejects connection for host ..., user "qpanel_dev_app", database "postgres"
```

## 4. Verify

From the machine that runs the environment (your own machine for `dev` and `test`), with `QENV` set as in step 1:

```bash
PG='host=<postgres-host> port=5432 sslmode=disable'
read -rsp "Password of qpanel_${QENV}_app: " APP_PW && echo
read -rsp "Password of qpanel_${QENV}_migrator: " MIG_PW && echo
app() { PGPASSWORD=$APP_PW psql "$PG dbname=qpanel_$QENV user=qpanel_${QENV}_app" -X -c "$1"; }
mig() { PGPASSWORD=$MIG_PW psql "$PG dbname=qpanel_$QENV user=qpanel_${QENV}_migrator" -X -c "$1"; }

app 'SELECT current_user, current_schema()'    # qpanel_dev_app | qpanel
app "SELECT 'A'::citext = 'a' AS citext_ok"    # t
app 'CREATE TABLE check_ddl (id int)'          # ERROR:  permission denied for schema qpanel
app 'CREATE TABLE public.check_ddl (id int)'   # ERROR:  permission denied for schema public
mig 'CREATE TABLE check_grants (id int)'       # CREATE TABLE
app 'INSERT INTO check_grants VALUES (1)'      # INSERT 0 1
app 'DROP TABLE check_grants'                  # ERROR:  must be owner of table check_grants
mig 'DROP TABLE check_grants'                  # DROP TABLE
```

The `INSERT` proves the default privileges: a table the migrator creates is open to the app role for
rows without any extra `GRANT`.

Then try another environment's database (for `prod`, use `qpanel_dev` instead):

```bash
PGPASSWORD=$APP_PW psql "$PG dbname=qpanel_prod user=qpanel_${QENV}_app" -X -c 'SELECT 1'
```

It must fail with `permission denied for database "qpanel_prod"`: the LAN rule of step 3 lets the login
through, and `REVOKE ALL ON DATABASE … FROM PUBLIC` in `bootstrap.sql` is what stops it. Then clear the
shell:

```bash
unset APP_PW MIG_PW
```

The backup role, once step 6 has made the tables: it reads them, and may change none.

```bash
read -rsp "Password of qpanel_${QENV}_backup: " BAK_PW && echo
bak() { PGPASSWORD=$BAK_PW psql "$PG dbname=qpanel_$QENV user=qpanel_${QENV}_backup" -X -c "$1"; }
bak 'SELECT count(*) FROM client'                                                  # a number
bak "SELECT has_table_privilege('qpanel.client', 'INSERT, UPDATE, DELETE, TRUNCATE')"   # f
unset BAK_PW
```

## 5. Configure qPanel

Every deployment has its own `.env.shared` (workspace root, template `env.shared.example`) and its own
`BEs/qpanel-db-setup/.env` (template `env.example`). The migrator's URL goes **only** in
`qpanel-db-setup`'s `.env`, never in `.env.shared`, so no service ever has DDL rights in its environment.
The backup role's URL (`DATABASE_BACKUP_URL`) goes in neither: only the settings file of the machine that makes
the dumps holds it (workspace `ops/backup/README.md`).

**A developer's machine** (`dev` and `test`):

```
# .env.shared
DATABASE_URL=postgresql://qpanel_dev_app:<password>@<postgres-host>:5432/qpanel_dev?sslmode=disable
DATABASE_URL_TEST=postgresql://qpanel_test_app:<password>@<postgres-host>:5432/qpanel_test?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_dev_migrator:<password>@<postgres-host>:5432/qpanel_dev?sslmode=disable
DATABASE_MIGRATOR_URL_TEST=postgresql://qpanel_test_migrator:<password>@<postgres-host>:5432/qpanel_test?sslmode=disable
```

**Staging**:

```
# .env.shared
DATABASE_URL=postgresql://qpanel_staging_app:<password>@<postgres-host>:5432/qpanel_staging?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_staging_migrator:<password>@<postgres-host>:5432/qpanel_staging?sslmode=disable
```

**Production**:

```
# .env.shared
DATABASE_URL=postgresql://qpanel_prod_app:<password>@<postgres-host>:5432/qpanel_prod?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_prod_migrator:<password>@<postgres-host>:5432/qpanel_prod?sslmode=disable
```

Staging and production leave `DATABASE_URL_TEST` and `DATABASE_MIGRATOR_URL_TEST` empty: the
integration tests run only on a developer's machine and in CI.

The hex passwords from step 1 go in as they are. A password with other characters must be
percent-encoded in the URL.

## 6. Create the tables

`bootstrap.sql` leaves an empty database. The tables come from the migrations in
`BEs/qpanel-db-setup/migrations/`, run by the migrator role, from `BEs/qpanel-db-setup`, with the
migrator URL of step 5 in its `.env`:

```bash
yarn migrate:status        # what is applied and what is pending, nothing changes
yarn migrate:up            # apply every pending migration, in one transaction
yarn migrate:down          # revert the last applied migration
yarn migrate:create <name> # a new, empty migration file (kebab-case name)
```

Add `--test` to any of them to use `DATABASE_MIGRATOR_URL_TEST` and `qpanel_test` instead of
`DATABASE_MIGRATOR_URL` and the environment of the `.env`. Nothing else chooses the target: to migrate
staging or production, run it on the machine whose `.env` holds that migrator URL.

What the runner guarantees, and why:

- It connects only as a role whose name ends in `_migrator`, and refuses before it changes anything
  otherwise. The services' app role has no DDL, so it could not migrate anyway; this stops a wrong URL in
  the wrong place from reaching the schema as someone else.
- It never prints a URL or a password, not even inside a driver's error message.
- All pending migrations run in **one transaction**: a failure in the third leaves the database as it was.
- The bookkeeping tables, `qpanel.kysely_migration` and `qpanel.kysely_migration_lock`, live in the
  `qpanel` schema, owned by the migrator. The last migration revokes the app role's access to them.
- `migrate:down` reverts one migration. Every migration has a working `down`, and the tests prove that
  reverting all of them and applying them again gives back the same schema.

Migrations are immutable once applied anywhere: to change a table, add a new migration.

## What each role can do

The same in every environment, each on its own database only:

| | `qpanel_<env>_migrator` | `qpanel_<env>_app` | `qpanel_<env>_backup` |
|---|---|---|---|
| Log in | yes, at most 5 connections | yes, at most 40 connections (400 in `qpanel_test`, set at every run) | yes, at most 3 connections |
| Superuser, create databases or roles, replication, bypass RLS | no | no | no |
| Connect to `qpanel_<env>` | yes, as owner | yes (`CONNECT` only) | yes (`CONNECT` only) |
| Connect to another environment's database | no | no | no |
| Create, alter, drop tables in `qpanel` | yes | no | no |
| `SELECT`, `INSERT`, `UPDATE`, `DELETE` rows | yes | yes, on every table the migrator creates, except Kysely's two bookkeeping tables (revoked) and `audit_event`, where it can only `INSERT` and `SELECT` | `SELECT` only, on every table, Kysely's two included |
| Sequences | yes | `USAGE`, `SELECT` | `SELECT` |
| Functions | yes | `EXECUTE` on the migrator's functions; nobody else gets them by default | no |
| `public` schema | closed | closed | closed |
| Session settings | `search_path=qpanel`, `timezone=UTC`, `lock_timeout=10s` | `search_path=qpanel`, `timezone=UTC`, `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s` | `search_path=qpanel`, `timezone=UTC`, `default_transaction_read_only=on` |

`REVOKE ALL ON DATABASE … FROM PUBLIC` keeps every other role on the server, superusers aside, out of each
database.

## Operations

### Change a password

As `postgres`, in `psql` (here production's app role):

```
\password qpanel_prod_app
```

Then put the new password in that environment's env file and restart its services. PostgreSQL holds one
password per role, so the services fail to connect between the change and their restart: do both
together.

### Remove an environment

⚠️ This deletes every row of that environment, with no undo. As `postgres` (here `dev`):

```sql
DROP DATABASE IF EXISTS qpanel_dev WITH (FORCE);
DROP ROLE IF EXISTS qpanel_dev_app, qpanel_dev_backup, qpanel_dev_migrator;
```

`WITH (FORCE)` (PostgreSQL 13 or later) closes open connections first. If you added a rule for this
environment to `pg_hba` (step 3), remove it the way you added it: `patronictl edit-config` on Patroni, the file and
`pg_reload_conf()` on a plain server.
