import { type Kysely, sql } from 'kysely'

// A database (or, for Redis, a db index or key prefix) that an application uses. The instance cannot be
// deleted while it has any (restrict). The unique constraint also serves that check.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.app_database (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_db_instance uuid NOT NULL,
      name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT app_database_id_db_instance_name_unique UNIQUE (id_db_instance, name),
      CONSTRAINT id_db_instance FOREIGN KEY (id_db_instance) REFERENCES qpanel.db_instance (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER app_database_set_updated_at BEFORE UPDATE ON qpanel.app_database
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.app_database;
  `.execute(db)
}
