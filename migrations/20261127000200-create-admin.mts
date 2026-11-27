import { type Kysely, sql } from 'kysely'

// The singleton admin (ADR-008): `id` is the primary key and must be 1, so a second row cannot exist.
// `email` is citext from the qpanel schema, where bootstrap.sql installs it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.admin (
      id smallint PRIMARY KEY DEFAULT 1,
      email qpanel.citext NOT NULL,
      password_hash text NOT NULL,
      password_changed_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT admin_singleton CHECK (id = 1),
      CONSTRAINT admin_email_unique UNIQUE (email)
    );
    CREATE TRIGGER admin_set_updated_at BEFORE UPDATE ON qpanel.admin
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.admin;
  `.execute(db)
}
