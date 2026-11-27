import { type Kysely, sql } from 'kysely'

// A service is a name and an optional port (ADR-012). The unique constraint also serves the cascade delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.service (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_subdomain uuid NOT NULL,
      name text NOT NULL,
      port integer,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT service_id_subdomain_name_unique UNIQUE (id_subdomain, name),
      CONSTRAINT service_port_range CHECK (port BETWEEN 1 AND 65535),
      CONSTRAINT id_subdomain FOREIGN KEY (id_subdomain) REFERENCES qpanel.subdomain (id) ON DELETE CASCADE
    );
    CREATE TRIGGER service_set_updated_at BEFORE UPDATE ON qpanel.service
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.service;
  `.execute(db)
}
