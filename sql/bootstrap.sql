-- qPanel — PostgreSQL bootstrap of ONE environment: its database and its three roles. Run it once per
-- environment, as a superuser, from any machine that reaches the server:
--
--   psql "host=<postgres-host> port=5432 dbname=postgres user=postgres sslmode=disable" \
--        -v env=dev -f BEs/qpanel-db-setup/sql/bootstrap.sql
--
-- env is one of:
--
--   dev      a developer's machine: the app while it is developed
--   test     a developer's machine: the integration tests (CI creates its own throwaway one in Docker)
--   staging  the deployment a release is checked on before production
--   prod     production
--
-- For env=<env> it creates the following; no two environments share a role, a password or a database:
--
--   qpanel_<env>_migrator  LOGIN; owns qpanel_<env> and every object in it. Used only by
--                          qpanel-db-setup (migrations, key rotation): DATABASE_MIGRATOR_URL(_TEST).
--   qpanel_<env>_app       LOGIN; data access only (SELECT/INSERT/UPDATE/DELETE, no DDL). Used by the
--                          services: DATABASE_URL(_TEST). Because it owns nothing, a migration can make
--                          `audit_event` append-only by revoking UPDATE/DELETE from it.
--   qpanel_<env>_backup    LOGIN; reads every table and sequence of schema `qpanel`, today's and those a
--                          later migration creates, and nothing else: no write, no DDL, no temporary table.
--                          Used only by the nightly dump (the workspace's ops/backup): DATABASE_BACKUP_URL.
--   qpanel_<env>           the database. Its schema is called `qpanel` in every environment, so the same
--                          migrations run on all of them.
--
-- Idempotent: rerunning it creates only what is missing and never touches an existing password. An
-- environment made before a role or a privilege was added to this file gets it from a rerun.
--
-- Passwords: for a role that has no password yet, psql asks for one at a hidden prompt (\password),
-- hashes it with SCRAM on this machine and sends only the hash — the plaintext never reaches this file,
-- the shell history or the server log. Non-interactive use (CI) may pass -v migrator_password=…,
-- -v app_password=… and -v backup_password=… instead; those are sent as plaintext SQL, so keep that to
-- throwaway databases. backup_password is optional there: a run that passes either of the other two is
-- never asked for it, and without it a new backup role gets no password, so it cannot log in with one.
-- A variable is used only for a role that has no password yet: a rerun that passes one for a role that has
-- a password keeps the old password and says so. To change a password, use \password in psql.
--
-- No TLS: the connection to the server is plain TCP (owner decision); SCRAM keeps passwords off
-- the wire, and stored secrets travel only as application-encrypted ciphertext.
--
-- It ends by printing what to check in pg_hba, this environment's env lines and the command that creates
-- its tables. Guide: docs/postgres.md.

\set ON_ERROR_STOP on
\set SHOW_CONTEXT never
SET password_encryption = 'scram-sha-256';

-- 0. Environment -----------------------------------------------------------------------------------

\if :{?env}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Missing environment: add -v env=dev, -v env=test, -v env=staging or -v env=prod'; END $$;
\endif

SELECT :'env' IN ('dev', 'test', 'staging', 'prod') AS env_ok \gset
\if :env_ok
\else
  DO $$ BEGIN RAISE EXCEPTION 'Unknown environment: env must be dev, test, staging or prod'; END $$;
\endif

\set db qpanel_ :env
\set migrator :db _migrator
\set app :db _app
\set backup :db _backup

-- 1. Roles -----------------------------------------------------------------------------------------

SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'migrator') AS new_migrator,
       NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app') AS new_app,
       NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'backup') AS new_backup
\gset

\if :new_migrator
  CREATE ROLE :"migrator" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
\endif
\if :new_app
  CREATE ROLE :"app" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40;
\endif
-- The app role's connection limit is set at every run, not only when the role is created, so a rerun brings an environment made
-- earlier, or a limit changed by hand, back to the figure of this file. 40 in every environment but `test`: in production the four
-- services share the role, and 40 keeps one of them from taking the server. The test database serves the Stryker workers of every
-- suite at once, 8 connections a worker, on a server that allows 5000 connections: 400 is a ceiling above what 28 workers hold and
-- small enough that one runaway suite cannot take a tenth of the server (workspace ADR-026).
SELECT CASE :'env' WHEN 'test' THEN 400 ELSE 40 END AS app_limit
\gset
ALTER ROLE :"app" CONNECTION LIMIT :app_limit;

-- A dump takes one connection; the other two are for a person looking at what it sees.
\if :new_backup
  CREATE ROLE :"backup" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 3;
\endif

ALTER ROLE :"migrator" SET search_path = qpanel;
ALTER ROLE :"migrator" SET timezone = 'UTC';
ALTER ROLE :"migrator" SET lock_timeout = '10s';

ALTER ROLE :"app" SET search_path = qpanel;
ALTER ROLE :"app" SET timezone = 'UTC';
ALTER ROLE :"app" SET statement_timeout = '15s';
ALTER ROLE :"app" SET idle_in_transaction_session_timeout = '60s';

-- Read-only by its privileges (section 3); the default below only makes a mistake fail earlier. No time
-- limit: a dump takes as long as it takes.
ALTER ROLE :"backup" SET search_path = qpanel;
ALTER ROLE :"backup" SET timezone = 'UTC';
ALTER ROLE :"backup" SET default_transaction_read_only = on;

-- Ask for every role still without a password, not only the ones this run created: a mistyped
-- confirmation stops the script after CREATE ROLE, and the rerun must ask again.
SELECT NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'migrator' AND rolpassword IS NOT NULL) AS ask_migrator,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'app' AND rolpassword IS NOT NULL) AS ask_app,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'backup' AND rolpassword IS NOT NULL) AS ask_backup
\gset

-- A password that is there is never replaced, not even by a variable: whoever uses the role would be locked
-- out, and nobody would know the new one.
\if :{?migrator_password}
  \if :ask_migrator
    ALTER ROLE :"migrator" PASSWORD :'migrator_password';
  \else
    \echo :migrator 'already has a password: it is kept, and migrator_password is ignored.'
  \endif
\elif :ask_migrator
  \echo 'Choose the password for' :migrator '(typed twice, hidden):'
  \password :migrator
\endif

\if :{?app_password}
  \if :ask_app
    ALTER ROLE :"app" PASSWORD :'app_password';
  \else
    \echo :app 'already has a password: it is kept, and app_password is ignored.'
  \endif
\elif :ask_app
  \echo 'Choose the password for' :app '(typed twice, hidden):'
  \password :app
\endif

-- A run that passes a password as a variable has nobody at a terminal (a service's CI written before this
-- role existed passes the two above and no third): it is not asked for one, and the role is left without.
\if :{?backup_password}
  \if :ask_backup
    ALTER ROLE :"backup" PASSWORD :'backup_password';
  \else
    \echo :backup 'already has a password: it is kept, and backup_password is ignored.'
  \endif
\elif :{?migrator_password}
\elif :{?app_password}
\elif :ask_backup
  \echo 'Choose the password for' :backup '(typed twice, hidden):'
  \password :backup
\endif

-- 2. Database --------------------------------------------------------------------------------------

SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname = :'db') AS new_db,
       EXISTS (SELECT FROM pg_database WHERE datname = :'db' AND pg_get_userbyid(datdba) <> :'migrator') AS foreign_owner
\gset

\if :foreign_owner
  \warn 'The database' :db 'exists but is not owned by' :migrator '— drop it, or make' :migrator 'its owner, then rerun.'
  DO $$ BEGIN RAISE EXCEPTION 'Database owned by another role'; END $$;
\endif

\if :new_db
  CREATE DATABASE :"db" OWNER :"migrator" ENCODING 'UTF8' TEMPLATE template0;
\endif

REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
-- CONNECT and nothing else: no temporary tables, so the app role can only use what the migrator made. The REVOKE is for a database that
-- an earlier version of this script granted TEMPORARY on (a rerun is safe, and is how it is taken back).
GRANT CONNECT ON DATABASE :"db" TO :"app";
REVOKE TEMPORARY ON DATABASE :"db" FROM :"app";
GRANT CONNECT ON DATABASE :"db" TO :"backup";

-- 3. Schema, extension and default privileges --------------------------------------------------------

\connect :db
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS qpanel AUTHORIZATION :"migrator";
REVOKE ALL ON SCHEMA qpanel FROM PUBLIC;
GRANT USAGE ON SCHEMA qpanel TO :"app";
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA qpanel;
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" IN SCHEMA qpanel
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO :"app";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" IN SCHEMA qpanel
  GRANT USAGE, SELECT ON SEQUENCES TO :"app";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" IN SCHEMA qpanel
  GRANT EXECUTE ON FUNCTIONS TO :"app";

-- The backup role: SELECT, which is what pg_dump needs to lock and to read a table or a sequence. Granted
-- on what exists (a database migrated before the role did) and by default on what the migrator creates
-- later. Not `pg_read_all_data`: that membership would read every database of the cluster.
GRANT USAGE ON SCHEMA qpanel TO :"backup";
GRANT SELECT ON ALL TABLES IN SCHEMA qpanel TO :"backup";
GRANT SELECT ON ALL SEQUENCES IN SCHEMA qpanel TO :"backup";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" IN SCHEMA qpanel
  GRANT SELECT ON TABLES TO :"backup";
ALTER DEFAULT PRIVILEGES FOR ROLE :"migrator" IN SCHEMA qpanel
  GRANT SELECT ON SEQUENCES TO :"backup";

-- 4. Report ----------------------------------------------------------------------------------------

\connect postgres
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolconnlimit AS conn_limit,
       r.rolpassword IS NOT NULL AS has_password
FROM pg_authid r WHERE r.rolname IN (:'migrator', :'app', :'backup') ORDER BY 1;
SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = :'db';

-- 5. What to do next: pg_hba and the env lines of this environment ---------------------------------

SELECT format('DATABASE_URL%s=postgresql://%s:<password>@<postgres-host>:5432/%s?sslmode=disable',
              CASE :'env' WHEN 'test' THEN '_TEST' ELSE '' END, :'app', :'db') AS app_url,
       format('DATABASE_MIGRATOR_URL%s=postgresql://%s:<password>@<postgres-host>:5432/%s?sslmode=disable',
              CASE :'env' WHEN 'test' THEN '_TEST' ELSE '' END, :'migrator', :'db') AS migrator_url,
       format('DATABASE_BACKUP_URL=postgresql://%s:<password>@<postgres-host>:5432/%s?sslmode=disable',
              :'backup', :'db') AS backup_url,
       format('yarn migrate:up%s', CASE :'env' WHEN 'test' THEN ' --test' ELSE '' END) AS migrate_command,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'backup' AND rolpassword IS NOT NULL) AS backup_unset
\gset

\echo
\echo 'Next steps for' :env '(docs/postgres.md):'
\echo
\echo '1. pg_hba: if the server already has a rule that admits these roles from your machines (for example'
\echo '   host all all <lan-subnet> md5), there is nothing to add. Otherwise add one: with Patroni through'
\echo '   patronictl edit-config, on a plain server in pg_hba.conf followed by pg_reload_conf() (docs/postgres.md, step 3).'
\echo
\echo '2. Put the passwords you just chose into these lines:'
\echo
\echo '   workspace root .env.shared:'
\echo '     ' :app_url
\echo '   BEs/qpanel-db-setup/.env (never in .env.shared):'
\echo '     ' :migrator_url
\echo '   the settings file of the machine that makes the dumps (workspace ops/backup/README.md), if there is one:'
\echo '     ' :backup_url
\echo
\echo '3. Create the tables, from BEs/qpanel-db-setup (docs/postgres.md, step 6):'
\echo '     ' :migrate_command
\if :backup_unset
  \echo
  \echo 'No password is set for' :backup '- it cannot log in with one. Rerun with no password variable to be'
  \echo 'asked for it, or with -v backup_password=<password>.'
\endif
