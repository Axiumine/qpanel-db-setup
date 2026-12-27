import { type Kysely, sql } from 'kysely'

// The shell, the note and the account password of an SSH user go (parent ADR-110): an account of a server is a row of
// `server_system_user`. Refuses while an SSH user holds any of the three, so that nothing typed is dropped silently: a password
// cannot move by itself, since its ciphertext is bound to what it is stored for.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT FROM qpanel.ssh_user WHERE shell IS NOT NULL OR notes IS NOT NULL OR id_password_secret IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'an SSH user keeps a shell, a note or an account password: remove them first';
      END IF;
    END
    $$;

    DROP TRIGGER ssh_user_delete_secrets ON qpanel.ssh_user;
    DROP FUNCTION qpanel.delete_ssh_user_secrets();
    ALTER TABLE qpanel.ssh_user DROP COLUMN shell, DROP COLUMN notes, DROP COLUMN id_password_secret;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.ssh_user
      ADD COLUMN shell text,
      ADD COLUMN notes text,
      ADD COLUMN id_password_secret uuid,
      ADD CONSTRAINT ssh_user_id_password_secret_unique UNIQUE (id_password_secret),
      ADD CONSTRAINT id_password_secret FOREIGN KEY (id_password_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT;
    CREATE FUNCTION qpanel.delete_ssh_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id = OLD.id_password_secret;
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER ssh_user_delete_secrets AFTER DELETE ON qpanel.ssh_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_ssh_user_secrets();
  `.execute(db)
}
