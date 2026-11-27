import { type Kysely, sql } from 'kysely'

// The index serves the client page, which lists the notes newest first, and the cascade delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.client_note (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_client uuid NOT NULL,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT id_client FOREIGN KEY (id_client) REFERENCES qpanel.client (id) ON DELETE CASCADE
    );
    CREATE INDEX client_note_id_client_created_at_idx ON qpanel.client_note (id_client, created_at DESC);
    CREATE TRIGGER client_note_set_updated_at BEFORE UPDATE ON qpanel.client_note
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.client_note;
  `.execute(db)
}
