# PostgreSQL: qPanel roles and databases

Creates what qPanel needs on `postgres.gio.lan`: two login roles, two databases, a `qpanel` schema in
each, and the privileges between them. `sql/bootstrap.sql` in this repo does it all; this file says how
to run it, what to add to `pg_hba.conf`, and how to check the result. Staging has its own roles and
database: [Staging](#staging).

**Requirements:** a superuser on the server (`postgres`), `psql` on the machine you run it from, and the
`citext` extension on the server (it ships with the Debian `postgresql` package).

`bootstrap.sql`, `bootstrap-staging.sql` and every SQL and `psql` command below were run on a local PostgreSQL 16 with `psql` 19.
The `scp` / `ssh` lines were not: they depend on your server.

## Contents

- [Overview](#overview)
- [The gio.lan server](#the-giolan-server)
- [1. Generate the passwords](#1-generate-the-passwords)
- [2. Run bootstrap.sql](#2-run-bootstrapsql)
- [3. Allow the roles in pg_hba.conf](#3-allow-the-roles-in-pg_hbaconf)
- [4. Verify](#4-verify)
- [5. Configure qPanel](#5-configure-qpanel)
- [Staging](#staging)
- [What each role can do](#what-each-role-can-do)
- [Operations](#operations)

## Overview

| Role | Used by | Can |
|---|---|---|
| `qpanel_migrator` | `qpanel-db-setup` only (migrations, key rotation) | owns both databases and every object in them |
| `qpanel_app` | the four services | read and write rows only: no `CREATE`, `ALTER`, `DROP` |

| Database | Used for |
|---|---|
| `qpanel` | the application |
| `qpanel_test` | local integration tests (CI uses its own Docker database) |
| `qpanel_staging` | staging, with its own two roles: [Staging](#staging) |

Every database holds a `qpanel` schema, which is each role's `search_path`; the `public` schema is closed.

`qpanel_app` owns nothing on purpose: a migration can then make `audit_event` append-only by revoking
`UPDATE` and `DELETE` from it, and a bug in a service cannot change the schema. Never let a service
connect as `qpanel_migrator`.

## The gio.lan server

| Item | Value |
|---|---|
| Host | `postgres.gio.lan` = `192.168.100.202` (the same machine as Redis `db2`) |
| Port | `5432` |
| TLS | none, `sslmode=disable` (owner decision); SCRAM keeps passwords off the wire |
| Password hashing | `scram-sha-256` |

## 1. Generate the passwords

One random password per role, 64 hex characters, so it needs no escaping in a connection URL:

```bash
openssl rand -hex 32     # qpanel_migrator
openssl rand -hex 32     # qpanel_app
```

Save both in your password manager. Step 2 asks for each one, and step 5 puts them in the env files.

## 2. Run bootstrap.sql

The script must run as a superuser. Choose one of the two ways.

**On the server** (no remote superuser login needed). From the workspace root:

```bash
scp BEs/qpanel-db-setup/sql/bootstrap.sql root@postgres.gio.lan:/tmp/qpanel-bootstrap.sql
ssh -t root@postgres.gio.lan "su - postgres -c 'psql -f /tmp/qpanel-bootstrap.sql' && rm /tmp/qpanel-bootstrap.sql"
```

**From your machine**, if `postgres` may log in over the network:

```bash
psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
  -f BEs/qpanel-db-setup/sql/bootstrap.sql
```

psql asks for each password at a hidden prompt; paste the ones from step 1:

```
Choose the password for qpanel_migrator (typed twice, hidden):
Enter new password for user "qpanel_migrator":
Enter it again:
Choose the password for qpanel_app (typed twice, hidden):
Enter new password for user "qpanel_app":
Enter it again:
```

psql hashes each password with SCRAM on your side, so the server, its log and the shell history never
see the plaintext. The script ends with a report:

```
     rolname     | login | superuser | conn_limit | has_password
-----------------+-------+-----------+------------+--------------
 qpanel_app      | t     | f         |         40 | t
 qpanel_migrator | t     | f         |          5 | t

   datname   |      owner
-------------+-----------------
 qpanel      | qpanel_migrator
 qpanel_test | qpanel_migrator

 hba_file
-----------------------------------------
 /etc/postgresql/<version>/main/pg_hba.conf
```

`has_password` must be `t` for both roles. If the two passwords you typed differ, the script stops with
`Passwords didn't match.`: run it again, and it asks only for the roles that still have no password.

The script is safe to rerun at any time: it creates only what is missing and never changes an existing
password.

## 3. Allow the roles in pg_hba.conf

Open the file printed as `hba_file` in step 2, on the server, and add this line **above** any broader
rule that would match first:

```
host  qpanel,qpanel_test  qpanel_migrator,qpanel_app  192.168.100.0/24  scram-sha-256
```

It lets the two roles reach only the two qPanel databases, only from the LAN, only with SCRAM. Narrow
the network to the hosts the services, the migrations and the tests run on if you prefer.

Before reloading, check that the server reads the line and finds no error in the file (as `postgres`,
in `psql`):

```sql
SELECT line_number, database, user_name, address, auth_method, error
FROM pg_hba_file_rules
WHERE 'qpanel_app' = ANY (user_name) OR error IS NOT NULL;
```

One row, the new line, with an empty `error`. Then reload:

```sql
SELECT pg_reload_conf();
```

## 4. Verify

From your machine, log in as each role:

```bash
PG='host=postgres.gio.lan port=5432 sslmode=disable'
read -rsp 'Password of qpanel_app: ' APP_PW && echo
read -rsp 'Password of qpanel_migrator: ' MIG_PW && echo
app() { PGPASSWORD=$APP_PW psql "$PG dbname=${DB:-qpanel} user=qpanel_app" -X -c "$1"; }
mig() { PGPASSWORD=$MIG_PW psql "$PG dbname=${DB:-qpanel} user=qpanel_migrator" -X -c "$1"; }

app 'SELECT current_user, current_schema()'    # qpanel_app | qpanel
app "SELECT 'A'::citext = 'a' AS citext_ok"    # t
app 'CREATE TABLE check_ddl (id int)'          # ERROR:  permission denied for schema qpanel
app 'CREATE TABLE public.check_ddl (id int)'   # ERROR:  permission denied for schema public
mig 'CREATE TABLE check_grants (id int)'       # CREATE TABLE
app 'INSERT INTO check_grants VALUES (1)'      # INSERT 0 1
app 'DROP TABLE check_grants'                  # ERROR:  must be owner of table check_grants
mig 'DROP TABLE check_grants'                  # DROP TABLE
```

The `INSERT` proves the default privileges: a table the migrator creates is open to `qpanel_app` for rows
without any extra `GRANT`.

Run the same lines against the test database with `export DB=qpanel_test`, then clear the shell:

```bash
unset DB APP_PW MIG_PW
```

## 5. Configure qPanel

`qpanel_app`, in the workspace root's `.env.shared` (template `env.shared.example`):

```
DATABASE_URL=postgresql://qpanel_app:<app password>@postgres.gio.lan:5432/qpanel?sslmode=disable
DATABASE_URL_TEST=postgresql://qpanel_app:<app password>@postgres.gio.lan:5432/qpanel_test?sslmode=disable
```

`qpanel_migrator`, **only** in `BEs/qpanel-db-setup/.env` (template `env.example`), never in `.env.shared`:

```
DATABASE_MIGRATOR_URL=postgresql://qpanel_migrator:<migrator password>@postgres.gio.lan:5432/qpanel?sslmode=disable
DATABASE_MIGRATOR_URL_TEST=postgresql://qpanel_migrator:<migrator password>@postgres.gio.lan:5432/qpanel_test?sslmode=disable
```

The hex passwords from step 1 go in as they are. A password with other characters must be
percent-encoded in the URL.

## Staging

Staging is where a release is checked before it goes to production. It gets its own database and its
own two roles, created by `sql/bootstrap-staging.sql`, so a staging deployment's passwords cannot reach
production rows, and the reverse. The schema inside is still called `qpanel`, so the same migrations run
on both.

| | Production | Staging |
|---|---|---|
| Database | `qpanel` | `qpanel_staging` |
| Migrator role | `qpanel_migrator` | `qpanel_staging_migrator` |
| App role | `qpanel_app` | `qpanel_staging_app` |
| Script | `sql/bootstrap.sql` | `sql/bootstrap-staging.sql` |

The steps are the production ones with the staging names.

1. Two new passwords, never the production ones:
   ```bash
   openssl rand -hex 32     # qpanel_staging_migrator
   openssl rand -hex 32     # qpanel_staging_app
   ```
2. Run the staging script, on the server:
   ```bash
   scp BEs/qpanel-db-setup/sql/bootstrap-staging.sql root@postgres.gio.lan:/tmp/qpanel-bootstrap-staging.sql
   ssh -t root@postgres.gio.lan "su - postgres -c 'psql -f /tmp/qpanel-bootstrap-staging.sql' && rm /tmp/qpanel-bootstrap-staging.sql"
   ```
   or from your machine:
   ```bash
   psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
     -f BEs/qpanel-db-setup/sql/bootstrap-staging.sql
   ```
   It asks for the two passwords, then reports both staging roles with `has_password` = `t` and
   `qpanel_staging` owned by `qpanel_staging_migrator`. A mistyped confirmation works as in production:
   run it again.
3. Add this line to `pg_hba.conf`, above any broader rule:
   ```
   host  qpanel_staging  qpanel_staging_migrator,qpanel_staging_app  192.168.100.0/24  scram-sha-256
   ```
   Check it with the query of step 3, using `'qpanel_staging_app' = ANY (user_name)`, then reload.
4. Verify, from your machine:
   ```bash
   PG='host=postgres.gio.lan port=5432 sslmode=disable'
   read -rsp 'Password of qpanel_staging_app: ' APP_PW && echo
   read -rsp 'Password of qpanel_staging_migrator: ' MIG_PW && echo
   app() { PGPASSWORD=$APP_PW psql "$PG dbname=${DB:-qpanel_staging} user=qpanel_staging_app" -X -c "$1"; }
   mig() { PGPASSWORD=$MIG_PW psql "$PG dbname=${DB:-qpanel_staging} user=qpanel_staging_migrator" -X -c "$1"; }

   app 'SELECT current_user, current_schema()'    # qpanel_staging_app | qpanel
   app "SELECT 'A'::citext = 'a' AS citext_ok"    # t
   app 'CREATE TABLE check_ddl (id int)'          # ERROR:  permission denied for schema qpanel
   app 'CREATE TABLE public.check_ddl (id int)'   # ERROR:  permission denied for schema public
   mig 'CREATE TABLE check_grants (id int)'       # CREATE TABLE
   app 'INSERT INTO check_grants VALUES (1)'      # INSERT 0 1
   app 'DROP TABLE check_grants'                  # ERROR:  must be owner of table check_grants
   mig 'DROP TABLE check_grants'                  # DROP TABLE

   DB=qpanel app 'SELECT 1'                       # FATAL: refused, staging cannot reach production
   unset APP_PW MIG_PW
   ```
   The last line fails either in `pg_hba.conf` (`pg_hba.conf rejects connection` or `no pg_hba.conf
   entry`) or, if a broader rule lets it through, with `permission denied for database "qpanel"`.
5. In the **staging deployment's** env files, the same keys as production with the staging values:
   ```
   DATABASE_URL=postgresql://qpanel_staging_app:<staging app password>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable
   DATABASE_MIGRATOR_URL=postgresql://qpanel_staging_migrator:<staging migrator password>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable
   ```
   `DATABASE_MIGRATOR_URL` goes only in `qpanel-db-setup`'s `.env` there, as in production. Staging sets
   no `_TEST` keys: integration tests run locally and in CI.

## What each role can do

| | `qpanel_migrator` | `qpanel_app` |
|---|---|---|
| Log in | yes, at most 5 connections | yes, at most 40 connections |
| Superuser, create databases or roles, replication, bypass RLS | no | no |
| Connect to `qpanel`, `qpanel_test` | yes, as owner | yes (`CONNECT`, `TEMPORARY`) |
| Create, alter, drop tables in `qpanel` | yes | no |
| `SELECT`, `INSERT`, `UPDATE`, `DELETE` rows | yes | yes, on every table the migrator creates |
| Sequences | yes | `USAGE`, `SELECT` |
| Functions | yes | `EXECUTE` on the migrator's functions; nobody else gets them by default |
| `public` schema | closed | closed |
| Session settings | `search_path=qpanel`, `timezone=UTC`, `lock_timeout=10s` | `search_path=qpanel`, `timezone=UTC`, `statement_timeout=15s`, `idle_in_transaction_session_timeout=60s` |

`REVOKE ALL ON DATABASE … FROM PUBLIC` also keeps every other role on the server, superusers aside, out of
both databases.

The staging roles have exactly the same rights as their production counterparts, on `qpanel_staging`
only.

## Operations

### Change a password

As `postgres`, in `psql`:

```
\password qpanel_app
```

Then put the new password in the env file and restart the services. PostgreSQL holds one password per
role, so the services fail to connect between the change and their restart: do both together.

### Remove qPanel

⚠️ This deletes every qPanel row, with no undo. As `postgres`:

```sql
DROP DATABASE IF EXISTS qpanel WITH (FORCE);
DROP DATABASE IF EXISTS qpanel_test WITH (FORCE);
DROP ROLE IF EXISTS qpanel_app, qpanel_migrator;
```

Staging only:

```sql
DROP DATABASE IF EXISTS qpanel_staging WITH (FORCE);
DROP ROLE IF EXISTS qpanel_staging_app, qpanel_staging_migrator;
```

`WITH (FORCE)` (PostgreSQL 13 or later) closes open connections first. Then remove the matching line from
`pg_hba.conf` and reload.
