-- qPanel — PostgreSQL bootstrap of ONE environment: its database and its two roles. Run it once per
-- environment, as a superuser, from any machine that reaches the server:
--
--   psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
--        -v env=dev -f BEs/qpanel-db-setup/sql/bootstrap.sql
--
-- env is one of:
--
--   dev      this PC: the app while it is developed
--   test     this PC: the integration tests (CI creates its own throwaway one in Docker)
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
--   qpanel_<env>           the database. Its schema is called `qpanel` in every environment, so the same
--                          migrations run on all of them.
--
-- Idempotent: rerunning it creates only what is missing and never touches an existing password.
--
-- Passwords: for a role that has no password yet, psql asks for one at a hidden prompt (\password),
-- hashes it with SCRAM on this machine and sends only the hash — the plaintext never reaches this file,
-- the shell history or the server log. Non-interactive use (CI) may pass -v migrator_password=… and
-- -v app_password=… instead; those are sent as plaintext SQL, so keep that to throwaway databases.
--
-- No TLS: the connection to postgres.gio.lan is plain TCP (owner decision); SCRAM keeps passwords off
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

-- 1. Roles -----------------------------------------------------------------------------------------

SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'migrator') AS new_migrator,
       NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'app') AS new_app
\gset

\if :new_migrator
  CREATE ROLE :"migrator" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
\endif
\if :new_app
  CREATE ROLE :"app" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40;
\endif

ALTER ROLE :"migrator" SET search_path = qpanel;
ALTER ROLE :"migrator" SET timezone = 'UTC';
ALTER ROLE :"migrator" SET lock_timeout = '10s';

ALTER ROLE :"app" SET search_path = qpanel;
ALTER ROLE :"app" SET timezone = 'UTC';
ALTER ROLE :"app" SET statement_timeout = '15s';
ALTER ROLE :"app" SET idle_in_transaction_session_timeout = '60s';

-- Ask for every role still without a password, not only the ones this run created: a mistyped
-- confirmation stops the script after CREATE ROLE, and the rerun must ask again.
SELECT NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'migrator' AND rolpassword IS NOT NULL) AS ask_migrator,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = :'app' AND rolpassword IS NOT NULL) AS ask_app
\gset

\if :{?migrator_password}
  ALTER ROLE :"migrator" PASSWORD :'migrator_password';
\elif :ask_migrator
  \echo 'Choose the password for' :migrator '(typed twice, hidden):'
  \password :migrator
\endif

\if :{?app_password}
  ALTER ROLE :"app" PASSWORD :'app_password';
\elif :ask_app
  \echo 'Choose the password for' :app '(typed twice, hidden):'
  \password :app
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
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO :"app";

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

-- 4. Report ----------------------------------------------------------------------------------------

\connect postgres
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolconnlimit AS conn_limit,
       r.rolpassword IS NOT NULL AS has_password
FROM pg_authid r WHERE r.rolname IN (:'migrator', :'app') ORDER BY 1;
SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = :'db';

-- 5. What to do next: pg_hba and the env lines of this environment ---------------------------------

SELECT format('DATABASE_URL%s=postgresql://%s:<password>@postgres.gio.lan:5432/%s?sslmode=disable',
              CASE :'env' WHEN 'test' THEN '_TEST' ELSE '' END, :'app', :'db') AS app_url,
       format('DATABASE_MIGRATOR_URL%s=postgresql://%s:<password>@postgres.gio.lan:5432/%s?sslmode=disable',
              CASE :'env' WHEN 'test' THEN '_TEST' ELSE '' END, :'migrator', :'db') AS migrator_url,
       format('yarn migrate:up%s', CASE :'env' WHEN 'test' THEN ' --test' ELSE '' END) AS migrate_command
\gset

\echo
\echo 'Next steps for' :env '(docs/postgres.md):'
\echo
\echo '1. pg_hba is managed by Patroni, not by hand. The cluster already has'
\echo '   host all all 192.168.100.0/24 md5, which admits both roles: nothing to add unless the machine the'
\echo '   environment runs on is outside that range (docs/postgres.md, step 3).'
\echo
\echo '2. Put the passwords you just chose into these lines:'
\echo
\echo '   workspace root .env.shared:'
\echo '     ' :app_url
\echo '   BEs/qpanel-db-setup/.env (never in .env.shared):'
\echo '     ' :migrator_url
\echo
\echo '3. Create the tables, from BEs/qpanel-db-setup (docs/postgres.md, step 6):'
\echo '     ' :migrate_command
