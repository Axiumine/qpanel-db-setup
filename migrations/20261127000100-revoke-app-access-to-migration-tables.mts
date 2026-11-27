import { type Kysely, sql } from 'kysely'

// Kysely's two bookkeeping tables are created by the migrator, so the default privileges of bootstrap.sql
// hand the app role SELECT, INSERT, UPDATE and DELETE on them. A service that could rewrite them could make
// the next `migrate:up` run a migration twice, so the app role gets nothing on them. Not in
// docs/data-model.md, which lists the data tables only. The app role is derived from the role that runs
// the migration (qpanel_<env>_migrator gives qpanel_<env>_app), and anything else fails loudly.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    DECLARE
      app_role text;
    BEGIN
      IF current_user !~ '^qpanel_(dev|test|staging|prod)_migrator$' THEN
        RAISE EXCEPTION 'this migration must run as qpanel_<env>_migrator, not as %', current_user;
      END IF;
      app_role := regexp_replace(current_user, '_migrator$', '_app');
      EXECUTE format('REVOKE ALL ON TABLE qpanel.kysely_migration, qpanel.kysely_migration_lock FROM %I', app_role);
    END
    $$;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    DECLARE
      app_role text;
    BEGIN
      IF current_user !~ '^qpanel_(dev|test|staging|prod)_migrator$' THEN
        RAISE EXCEPTION 'this migration must run as qpanel_<env>_migrator, not as %', current_user;
      END IF;
      app_role := regexp_replace(current_user, '_migrator$', '_app');
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE qpanel.kysely_migration, qpanel.kysely_migration_lock TO %I',
        app_role
      );
    END
    $$;
  `.execute(db)
}
