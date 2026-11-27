import { type Kysely, sql } from 'kysely'

// A management account of an instance (root, postgres, userAdminAnyDatabase, ...). `id_secret` is nullable
// and unique, and restricts the delete of the secret; the AFTER DELETE trigger removes the secret of a
// deleted row, which is what makes the restrict safe. `host_pattern` matters for MySQL only, `auth_database`
// for MongoDB only.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.db_account (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_db_instance uuid NOT NULL,
      username text NOT NULL,
      auth_database text,
      host_pattern text DEFAULT '%',
      roles text[] NOT NULL DEFAULT '{}',
      id_secret uuid,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT db_account_id_secret_unique UNIQUE (id_secret),
      CONSTRAINT id_db_instance FOREIGN KEY (id_db_instance) REFERENCES qpanel.db_instance (id) ON DELETE CASCADE,
      CONSTRAINT id_secret FOREIGN KEY (id_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE INDEX db_account_id_db_instance_idx ON qpanel.db_account (id_db_instance);
    CREATE TRIGGER db_account_set_updated_at BEFORE UPDATE ON qpanel.db_account
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE TRIGGER db_account_delete_secret AFTER DELETE ON qpanel.db_account
      FOR EACH ROW WHEN (OLD.id_secret IS NOT NULL) EXECUTE FUNCTION qpanel.delete_owned_secret();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.db_account;
  `.execute(db)
}
