import { type Kysely, sql } from 'kysely'

// Same secret rules as db_account: nullable, unique, restricting, and removed by the AFTER DELETE trigger
// when the row goes. The unique constraint also serves the cascade delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.app_database_user (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_app_database uuid NOT NULL,
      username text NOT NULL,
      host_pattern text DEFAULT '%',
      roles text[] NOT NULL DEFAULT '{}',
      id_secret uuid,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT app_database_user_id_app_database_username_unique UNIQUE (id_app_database, username),
      CONSTRAINT app_database_user_id_secret_unique UNIQUE (id_secret),
      CONSTRAINT id_app_database FOREIGN KEY (id_app_database) REFERENCES qpanel.app_database (id) ON DELETE CASCADE,
      CONSTRAINT id_secret FOREIGN KEY (id_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER app_database_user_set_updated_at BEFORE UPDATE ON qpanel.app_database_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE TRIGGER app_database_user_delete_secret AFTER DELETE ON qpanel.app_database_user
      FOR EACH ROW WHEN (OLD.id_secret IS NOT NULL) EXECUTE FUNCTION qpanel.delete_owned_secret();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.app_database_user;
  `.execute(db)
}
