import { type Kysely, sql } from 'kysely'

// Append-only for the app role: it is derived from the role that runs this migration
// (qpanel_<env>_migrator gives qpanel_<env>_app), anything else fails loudly, and the app role loses
// UPDATE, DELETE and TRUNCATE on this one table. It owns nothing, so it cannot grant them back.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.audit_event (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      action text NOT NULL,
      entity_type text,
      entity_id text,
      ip inet,
      user_agent text,
      detail jsonb NOT NULL DEFAULT '{}'::jsonb
    );

    DO $$
    DECLARE
      app_role text;
    BEGIN
      IF current_user !~ '^qpanel_(dev|test|staging|prod)_migrator$' THEN
        RAISE EXCEPTION 'this migration must run as qpanel_<env>_migrator, not as %', current_user;
      END IF;
      app_role := regexp_replace(current_user, '_migrator$', '_app');
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON TABLE qpanel.audit_event FROM %I', app_role);
    END
    $$;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.audit_event;
  `.execute(db)
}
