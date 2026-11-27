import { type Kysely, sql } from 'kysely'

// Ciphertext only (ADR-007): the application encrypts, the database never sees a key or a plaintext.
// `delete_owned_secret()` is the trigger function of every table that points at a secret with `id_secret`
// (db_account, app_database_user): when such a row is deleted, its secret goes with it, so no orphan
// ciphertext stays behind. It runs with the privileges of whoever deletes the row, which holds DELETE on
// `secret` like on every data table.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.secret (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      purpose text NOT NULL,
      ciphertext bytea NOT NULL,
      iv bytea NOT NULL,
      auth_tag bytea NOT NULL,
      wrapped_dek bytea NOT NULL,
      key_version integer NOT NULL,
      rotated_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TRIGGER secret_set_updated_at BEFORE UPDATE ON qpanel.secret
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();

    CREATE FUNCTION qpanel.delete_owned_secret() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id = OLD.id_secret;
      RETURN NULL;
    END
    $$;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP FUNCTION qpanel.delete_owned_secret();
    DROP TABLE qpanel.secret;
  `.execute(db)
}
