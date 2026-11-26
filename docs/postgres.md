# PostgreSQL: qPanel databases and roles

qPanel runs in four environments on `postgres.gio.lan`. Each has its own database and its own two login
roles, and nothing is shared between them. `sql/bootstrap.sql` creates one environment per run
(`-v env=dev`, `test`, `staging` or `prod`). This file says how to run it, what to add to `pg_hba.conf`,
how to check the result, and which env lines to fill in.

**Requirements:** a superuser on the server (`postgres`), `psql` on the machine you run it from, and the
`citext` extension on the server (it ships with the Debian `postgresql` package).

`bootstrap.sql` and every SQL and `psql` command below were run, for all four environments, on a local
PostgreSQL 16 with `psql` 19. The `scp` / `ssh` lines were not: they depend on your server.

## Contents

- [Environments](#environments)
- [Roles](#roles)
- [The gio.lan server](#the-giolan-server)
- [1. Generate the passwords](#1-generate-the-passwords)
- [2. Run bootstrap.sql](#2-run-bootstrapsql)
- [3. Allow the roles in pg_hba.conf](#3-allow-the-roles-in-pg_hbaconf)
- [4. Verify](#4-verify)
- [5. Configure qPanel](#5-configure-qpanel)
- [What each role can do](#what-each-role-can-do)
- [Operations](#operations)

## Environments

| | `dev` | `test` | `staging` | `prod` |
|---|---|---|---|---|
| What | the app while you develop it | the integration tests | the release, checked before production | production |
| Runs on | this PC | this PC | the staging machine | the production machine |
| Database | `qpanel_dev` | `qpanel_test` | `qpanel_staging` | `qpanel_prod` |
| Migrator role | `qpanel_dev_migrator` | `qpanel_test_migrator` | `qpanel_staging_migrator` | `qpanel_prod_migrator` |
| App role | `qpanel_dev_app` | `qpanel_test_app` | `qpanel_staging_app` | `qpanel_prod_app` |
| Create it | now | now | before the first staging deploy | before the first production deploy |

Every name ends with its environment on purpose. A `_dev` name in a production env file stands out at a
glance, and even if it slips through, it cannot connect: every role reaches only its own database.

CI does not use any of these. Each CI job starts a throwaway PostgreSQL in Docker and runs
`bootstrap.sql -v env=test` inside it.

## Roles

Each environment has the same two roles, with the environment in their name:

| Role | Used by | Can |
|---|---|---|
| `qpanel_<env>_migrator` | `qpanel-db-setup` only (migrations, key rotation) | owns its database and every object in it |
| `qpanel_<env>_app` | the four services | read and write rows only: no `CREATE`, `ALTER`, `DROP` |

Every database holds a `qpanel` schema, which is each role's `search_path`; the `public` schema is closed.
The schema has the same name in every environment, so the same migrations run on all four.

The app role owns nothing on purpose: a migration can then make `audit_event` append-only by revoking
`UPDATE` and `DELETE` from it, and a bug in a service cannot change the schema. Never let a service
connect as a migrator.

## The gio.lan server

| Item | Value |
|---|---|
| Host | `postgres.gio.lan` = `192.168.100.202` (the same machine as Redis `db2`) |
| Port | `5432` |
| TLS | none, `sslmode=disable` (owner decision); SCRAM keeps passwords off the wire |
| Password hashing | `scram-sha-256` |
| This PC | `192.168.100.10` |

## 1. Generate the passwords

Steps 1 to 4 are the same for every environment. Set the environment once, in the shell you will use:

```bash
QENV=dev     # dev, test, staging or prod
```

Two random passwords, 64 hex characters each, so they need no escaping in a connection URL:

```bash
openssl rand -hex 32     # qpanel_<env>_migrator
openssl rand -hex 32     # qpanel_<env>_app
```

Save both in your password manager under the role's full name. Never reuse a password in another
environment. Step 2 asks for each one, and step 5 puts them in the env files.

## 2. Run bootstrap.sql

The script must run as a superuser. Choose one of the two ways.

**On the server** (no remote superuser login needed). From the workspace root:

```bash
scp BEs/qpanel-db-setup/sql/bootstrap.sql root@postgres.gio.lan:/tmp/qpanel-bootstrap.sql
ssh -t root@postgres.gio.lan "su - postgres -c 'psql -v env=$QENV -f /tmp/qpanel-bootstrap.sql' && rm /tmp/qpanel-bootstrap.sql"
```

**From your machine**, if `postgres` may log in over the network:

```bash
psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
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
```

psql hashes each password with SCRAM on your side, so the server, its log and the shell history never
see the plaintext. The script then reports what exists, and prints the lines for steps 3 and 5:

```
       rolname       | login | superuser | conn_limit | has_password
---------------------+-------+-----------+------------+--------------
 qpanel_dev_app      | t     | f         |         40 | t
 qpanel_dev_migrator | t     | f         |          5 | t

  datname   |        owner
------------+---------------------
 qpanel_dev | qpanel_dev_migrator

 hba_file
-----------------------------------------
 /etc/postgresql/<version>/main/pg_hba.conf

Next steps for dev (docs/postgres.md):

1. Add this line to the hba_file above, ABOVE any broader rule. <client IP> is the machine the
   environment runs on (this PC for dev and test). Then, as postgres: SELECT pg_reload_conf();

      host  qpanel_dev  qpanel_dev_migrator,qpanel_dev_app  <client IP>/32  scram-sha-256

2. Put the passwords you just chose into these lines:

   workspace root .env.shared:
      DATABASE_URL=postgresql://qpanel_dev_app:<password>@postgres.gio.lan:5432/qpanel_dev?sslmode=disable
   BEs/qpanel-db-setup/.env (never in .env.shared):
      DATABASE_MIGRATOR_URL=postgresql://qpanel_dev_migrator:<password>@postgres.gio.lan:5432/qpanel_dev?sslmode=disable
```

`has_password` must be `t` for both roles. If the two passwords you typed differ, the script stops with
`Passwords didn't match.`: run it again, and it asks only for the roles that still have no password.

The script is safe to rerun at any time: it creates only what is missing and never changes an existing
password. It refuses to continue if the database already exists with another owner.

## 3. Allow the roles in pg_hba.conf

Open the file printed as `hba_file` in step 2, on the server, and add the environment's line **above**
any broader rule that would match first:

```
host  qpanel_dev      qpanel_dev_migrator,qpanel_dev_app          192.168.100.10/32       scram-sha-256
host  qpanel_test     qpanel_test_migrator,qpanel_test_app        192.168.100.10/32       scram-sha-256
host  qpanel_staging  qpanel_staging_migrator,qpanel_staging_app  <staging machine>/32    scram-sha-256
host  qpanel_prod     qpanel_prod_migrator,qpanel_prod_app        <production machine>/32 scram-sha-256
```

Each line lets two roles reach only their own database, only from the machine that runs that
environment, only with SCRAM. Replace the placeholders with the machines' IP addresses when you create
staging and production.

Before reloading, check that the server reads the lines and finds no error in the file (as `postgres`,
in `psql`):

```sql
SELECT line_number, database, user_name, address, auth_method, error
FROM pg_hba_file_rules
WHERE array_to_string(database, ',') LIKE 'qpanel%' OR error IS NOT NULL;
```

One row per qPanel line, each with an empty `error`. Then reload:

```sql
SELECT pg_reload_conf();
```

## 4. Verify

From the machine that runs the environment (this PC for `dev` and `test`), with `QENV` set as in step 1:

```bash
PG='host=postgres.gio.lan port=5432 sslmode=disable'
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

It must fail: `pg_hba.conf rejects connection` (or `no pg_hba.conf entry`), or, if a broader rule lets it
through, `permission denied for database "qpanel_prod"`. Then clear the shell:

```bash
unset APP_PW MIG_PW
```

## 5. Configure qPanel

Every deployment has its own `.env.shared` (workspace root, template `env.shared.example`) and its own
`BEs/qpanel-db-setup/.env` (template `env.example`). The migrator's URL goes **only** in
`qpanel-db-setup`'s `.env`, never in `.env.shared`, so no service ever has DDL rights in its environment.

**This PC** (`dev` and `test`):

```
# .env.shared
DATABASE_URL=postgresql://qpanel_dev_app:<password>@postgres.gio.lan:5432/qpanel_dev?sslmode=disable
DATABASE_URL_TEST=postgresql://qpanel_test_app:<password>@postgres.gio.lan:5432/qpanel_test?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_dev_migrator:<password>@postgres.gio.lan:5432/qpanel_dev?sslmode=disable
DATABASE_MIGRATOR_URL_TEST=postgresql://qpanel_test_migrator:<password>@postgres.gio.lan:5432/qpanel_test?sslmode=disable
```

**Staging**:

```
# .env.shared
DATABASE_URL=postgresql://qpanel_staging_app:<password>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_staging_migrator:<password>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable
```

**Production**:

```
# .env.shared
DATABASE_URL=postgresql://qpanel_prod_app:<password>@postgres.gio.lan:5432/qpanel_prod?sslmode=disable

# BEs/qpanel-db-setup/.env
DATABASE_MIGRATOR_URL=postgresql://qpanel_prod_migrator:<password>@postgres.gio.lan:5432/qpanel_prod?sslmode=disable
```

Staging and production leave `DATABASE_URL_TEST` and `DATABASE_MIGRATOR_URL_TEST` empty: the
integration tests run only on this PC and in CI.

The hex passwords from step 1 go in as they are. A password with other characters must be
percent-encoded in the URL.

## What each role can do

The same in every environment, each on its own database only:

| | `qpanel_<env>_migrator` | `qpanel_<env>_app` |
|---|---|---|
| Log in | yes, at most 5 connections | yes, at most 40 connections |
| Superuser, create databases or roles, replication, bypass RLS | no | no |
| Connect to `qpanel_<env>` | yes, as owner | yes (`CONNECT`, `TEMPORARY`) |
| Connect to another environment's database | no | no |
| Create, alter, drop tables in `qpanel` | yes | no |
| `SELECT`, `INSERT`, `UPDATE`, `DELETE` rows | yes | yes, on every table the migrator creates |
| Sequences | yes | `USAGE`, `SELECT` |
| Functions | yes | `EXECUTE` on the migrator's functions; nobody else gets them by default |
| `public` schema | closed | closed |
| Session settings | `search_path=qpanel`, `timezone=UTC`, `lock_timeout=10s` | `search_path=qpanel`, `timezone=UTC`, `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s` |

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
DROP ROLE IF EXISTS qpanel_dev_app, qpanel_dev_migrator;
```

`WITH (FORCE)` (PostgreSQL 13 or later) closes open connections first. Then remove the environment's line
from `pg_hba.conf` and reload.
