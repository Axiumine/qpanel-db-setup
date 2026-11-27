import { type Kysely, sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.datacenter (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name text NOT NULL,
      provider text,
      region text,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT datacenter_name_unique UNIQUE (name)
    );
    CREATE TRIGGER datacenter_set_updated_at BEFORE UPDATE ON qpanel.datacenter
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.datacenter;
  `.execute(db)
}
