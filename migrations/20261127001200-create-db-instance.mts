import { type Kysely, sql } from 'kysely'

// `environment` NULL means the instance is shared by every environment. Deleting an instance that still
// has app databases is refused by app_database.id_db_instance (restrict).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.db_instance (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      engine qpanel.db_engine NOT NULL,
      name text NOT NULL,
      version text,
      topology qpanel.db_topology NOT NULL,
      replica_set_name text,
      environment qpanel.environment,
      tls boolean NOT NULL DEFAULT false,
      srv_host text,
      params jsonb NOT NULL DEFAULT '{}'::jsonb,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT db_instance_name_unique UNIQUE (name)
    );
    CREATE TRIGGER db_instance_set_updated_at BEFORE UPDATE ON qpanel.db_instance
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.db_instance;
  `.execute(db)
}
