-- qPanel — PostgreSQL bootstrap. Run once, as a superuser, from any machine that reaches the server:
--
--   psql "host=postgres.gio.lan port=5432 dbname=postgres user=postgres sslmode=disable" \
--        -f BEs/qpanel-db-setup/sql/bootstrap.sql
--
-- Creates two roles, two databases and a `qpanel` schema in each, with the privileges the app needs:
--
--   qpanel_migrator  LOGIN; owns both databases and every object in them. Used only by qpanel-db-setup
--                    (migrations, key rotation). DATABASE_MIGRATOR_URL / DATABASE_MIGRATOR_URL_TEST.
--   qpanel_app       LOGIN; data access only (SELECT/INSERT/UPDATE/DELETE, no DDL). Used by the four
--                    services. Because it owns nothing, a migration can make `audit_event` append-only
--                    by revoking UPDATE/DELETE from it. DATABASE_URL / DATABASE_URL_TEST.
--
--   qpanel           the application database.
--   qpanel_test      the database the local integration tests run against (CI uses Docker instead).
--
-- Idempotent: re-running it changes nothing that exists and never touches an existing password.
--
-- Passwords: for a role that has no password yet, psql asks for one at a hidden prompt (\password),
-- hashes it with SCRAM on this machine and sends only the hash — the plaintext never reaches this file,
-- the shell history or the server log. Non-interactive use (CI) may pass -v migrator_password=… and
-- -v app_password=… instead; those are sent as plaintext SQL, so keep that to throwaway databases.
--
-- No TLS: the connection to postgres.gio.lan is plain TCP (owner decision); SCRAM keeps passwords off
-- the wire, and stored secrets travel only as application-encrypted ciphertext.
--
-- After this script, allow the two roles in pg_hba.conf (see the end of the file).

\set ON_ERROR_STOP on
SET password_encryption = 'scram-sha-256';

-- 1. Roles ---------------------------------------------------------------------------------------

SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'qpanel_migrator') AS new_migrator,
       NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'qpanel_app') AS new_app
\gset

SELECT 'CREATE ROLE qpanel_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5'
WHERE :'new_migrator'::boolean
\gexec

SELECT 'CREATE ROLE qpanel_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 40'
WHERE :'new_app'::boolean
\gexec

ALTER ROLE qpanel_migrator SET search_path = qpanel;
ALTER ROLE qpanel_migrator SET timezone = 'UTC';
ALTER ROLE qpanel_migrator SET lock_timeout = '10s';

ALTER ROLE qpanel_app SET search_path = qpanel;
ALTER ROLE qpanel_app SET timezone = 'UTC';
ALTER ROLE qpanel_app SET statement_timeout = '15s';
ALTER ROLE qpanel_app SET idle_in_transaction_session_timeout = '60s';

-- Ask for every role still without a password, not only the ones this run created: a mistyped
-- confirmation stops the script after CREATE ROLE, and the rerun must ask again.
SELECT NOT EXISTS (SELECT FROM pg_authid WHERE rolname = 'qpanel_migrator' AND rolpassword IS NOT NULL) AS ask_migrator,
       NOT EXISTS (SELECT FROM pg_authid WHERE rolname = 'qpanel_app' AND rolpassword IS NOT NULL) AS ask_app
\gset

\if :{?migrator_password}
  ALTER ROLE qpanel_migrator PASSWORD :'migrator_password';
\elif :ask_migrator
  \echo 'Choose the password for qpanel_migrator (typed twice, hidden):'
  \password qpanel_migrator
\endif

\if :{?app_password}
  ALTER ROLE qpanel_app PASSWORD :'app_password';
\elif :ask_app
  \echo 'Choose the password for qpanel_app (typed twice, hidden):'
  \password qpanel_app
\endif

-- 2. Databases -----------------------------------------------------------------------------------

SELECT 'CREATE DATABASE qpanel OWNER qpanel_migrator ENCODING ''UTF8'' TEMPLATE template0'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'qpanel')
\gexec

SELECT 'CREATE DATABASE qpanel_test OWNER qpanel_migrator ENCODING ''UTF8'' TEMPLATE template0'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'qpanel_test')
\gexec

REVOKE ALL ON DATABASE qpanel, qpanel_test FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE qpanel, qpanel_test TO qpanel_app;

-- 3. Schema, extension and default privileges — the same in both databases -----------------------

\connect qpanel
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS qpanel AUTHORIZATION qpanel_migrator;
REVOKE ALL ON SCHEMA qpanel FROM PUBLIC;
GRANT USAGE ON SCHEMA qpanel TO qpanel_app;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA qpanel;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qpanel_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT USAGE, SELECT ON SEQUENCES TO qpanel_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT EXECUTE ON FUNCTIONS TO qpanel_app;

\connect qpanel_test
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS qpanel AUTHORIZATION qpanel_migrator;
REVOKE ALL ON SCHEMA qpanel FROM PUBLIC;
GRANT USAGE ON SCHEMA qpanel TO qpanel_app;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA qpanel;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qpanel_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT USAGE, SELECT ON SEQUENCES TO qpanel_app;
ALTER DEFAULT PRIVILEGES FOR ROLE qpanel_migrator IN SCHEMA qpanel
  GRANT EXECUTE ON FUNCTIONS TO qpanel_app;

-- 4. Report ----------------------------------------------------------------------------------------

\connect postgres
SELECT r.rolname, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolconnlimit AS conn_limit,
       r.rolpassword IS NOT NULL AS has_password
FROM pg_authid r WHERE r.rolname LIKE 'qpanel%' ORDER BY 1;
SELECT datname, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname LIKE 'qpanel%' ORDER BY 1;
SHOW hba_file;

-- 5. pg_hba.conf — not SQL. Add this line to the file printed above, ABOVE any broader rule that would
--    match first, adjusting the network to where the app, the migrations and the tests connect from
--    (this workstation is 192.168.100.10):
--
--      host     qpanel,qpanel_test  qpanel_migrator,qpanel_app  192.168.100.0/24  scram-sha-256
--
--    then reload:   SELECT pg_reload_conf();
--
-- 6. Connection strings — percent-encode any special character in the passwords.
--
--    qpanel_app, in the workspace root's .env.shared (template env.shared.example):
--      DATABASE_URL=postgresql://qpanel_app:<pw>@postgres.gio.lan:5432/qpanel?sslmode=disable
--      DATABASE_URL_TEST=postgresql://qpanel_app:<pw>@postgres.gio.lan:5432/qpanel_test?sslmode=disable
--
--    qpanel_migrator, ONLY in BEs/qpanel-db-setup/.env (template env.example), never in .env.shared:
--      DATABASE_MIGRATOR_URL=postgresql://qpanel_migrator:<pw>@postgres.gio.lan:5432/qpanel?sslmode=disable
--      DATABASE_MIGRATOR_URL_TEST=postgresql://qpanel_migrator:<pw>@postgres.gio.lan:5432/qpanel_test?sslmode=disable
