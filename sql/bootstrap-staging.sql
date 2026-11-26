-- qPanel — PostgreSQL bootstrap for STAGING. Run once, as a superuser, from any machine that reaches the
-- server:
--
--   psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
--        -f BEs/qpanel-db-setup/sql/bootstrap-staging.sql
--
-- Staging repeats production's setup (bootstrap.sql) with its own roles and its own database, so nothing
-- a staging deployment holds (its passwords, its .env) can reach production rows, and the reverse:
--
--   qpanel_staging_migrator  LOGIN; owns qpanel_staging and every object in it. Used only by
--                            qpanel-db-setup on the staging deployment (DATABASE_MIGRATOR_URL there).
--   qpanel_staging_app       LOGIN; data access only (SELECT/INSERT/UPDATE/DELETE, no DDL). Used by the
--                            four staging services (DATABASE_URL there).
--
--   qpanel_staging           the staging database. Its schema is called `qpanel`, as in production, so the
--                            same migrations run on both.
--
-- Same rules as bootstrap.sql: idempotent, never changes an existing password, asks at a hidden prompt
-- for every role still without one (or takes -v migrator_password=… -v app_password=… on throwaway
-- databases only). Guide: docs/postgres.md, section Staging.

\set ON_ERROR_STOP on
SET password_encryption = 'scram-sha-256';

-- 1. Roles ---------------------------------------------------------------------------------------

SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'qpanel_staging_migrator') AS new_migrator,
       NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'qpanel_staging_app') AS new_app
\gset

SELECT 'CREATE ROLE qpanel_staging_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5'
WHERE :'new_migrator'::boolean
\gexec

SELECT 'CREATE ROLE qpanel_staging_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40'
WHERE :'new_app'::boolean
\gexec

ALTER ROLE qpanel_staging_migrator SET search_path = qpanel;
ALTER ROLE qpanel_staging_migrator SET timezone = 'UTC';
ALTER ROLE qpanel_staging_migrator SET lock_timeout = '10s';

ALTER ROLE qpanel_staging_app SET search_path = qpanel;
ALTER ROLE qpanel_staging_app SET timezone = 'UTC';
ALTER ROLE qpanel_staging_app SET statement_timeout = '15s';
ALTER ROLE qpanel_staging_app SET idle_in_transaction_session_timeout = '60s';

-- Ask for every role still without a password, not only the ones this run created: a mistyped
-- confirmation stops the script after CREATE ROLE, and the rerun must ask again.
SELECT NOT EXISTS (SELECT FROM pg_authid WHERE rolname = 'qpanel_staging_migrator' AND rolpassword IS NOT NULL) AS ask_migrator,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = 'qpanel_staging_app' AND rolpassword IS NOT NULL) AS ask_app
\gset

\if :{?migrator_password}
  ALTER ROLE qpanel_staging_migrator PASSWORD :'migrator_password';
\elif :ask_migrator
  \echo 'Choose the password for qpanel_staging_migrator (typed twice, hidden):'
  \password qpanel_staging_migrator
\endif

\if :{?app_password}
  ALTER ROLE qpanel_staging_app PASSWORD :'app_password';
\elif :ask_app
  \echo 'Choose the password for qpanel_staging_app (typed twice, hidden):'
  \password qpanel_staging_app
\endif

-- 2. Database ------------------------------------------------------------------------------------

SELECT 'CREATE DATABASE qpanel_staging OWNER qpanel_staging_migrator ENCODING ''UTF8'' TEMPLATE template0'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'qpanel_staging')
\gexec

REVOKE ALL ON DATABASE qpanel_staging FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE qpanel_staging TO qpanel_staging_app;

-- 3. Schema, extension and default privileges ------------------------------------------------------

\connect qpanel_staging
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS qpanel AUTHORIZATION qpanel_staging_migrator;
REVOKE ALL ON SCHEMA qpanel FROM PUBLIC;
GRANT USAGE ON SCHEMA qpanel TO qpanel_staging_app;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA qpanel;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_staging_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_staging_migrator IN SCHEMA qpanel
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qpanel_staging_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_staging_migrator IN SCHEMA qpanel
  GRANT USAGE, SELECT ON SEQUENCES TO qpanel_staging_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_staging_migrator IN SCHEMA qpanel
  GRANT EXECUTE ON FUNCTIONS TO qpanel_staging_app;

-- 4. Report ----------------------------------------------------------------------------------------

\connect postgres
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolconnlimit AS conn_limit,
       r.rolpassword IS NOT NULL AS has_password
FROM pg_authid r WHERE r.rolname IN ('qpanel_staging_migrator', 'qpanel_staging_app') ORDER BY 1;
SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = 'qpanel_staging';
SHOW hba_file;

-- 5. pg_hba.conf — not SQL. Add this line to the file printed above, ABOVE any broader rule that would
--    match first, adjusting the network to where the staging deployment connects from:
--
--      host     qpanel_staging  qpanel_staging_migrator,qpanel_staging_app  192.168.100.0/24  scram-sha-256
--
--    then reload:   SELECT pg_reload_conf();
--
-- 6. Connection strings, in the STAGING deployment's env files (same keys as production, other values):
--
--      DATABASE_URL=postgresql://qpanel_staging_app:<pw>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable
--      DATABASE_MIGRATOR_URL=postgresql://qpanel_staging_migrator:<pw>@postgres.gio.lan:5432/qpanel_staging?sslmode=disable
