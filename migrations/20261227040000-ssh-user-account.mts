import { type Kysely, sql } from 'kysely'

// What an SSH user keeps of the account itself, whatever the way they log in (parent ADR-107), each optional: the account's
// password (console, `su`, `sudo`), the shell it runs (`/bin/bash`) and a note. The password is a `secret` row of its own,
// which goes with its user, also when the delete cascades from the server. A way to log in keeps its own password (ADR-043).
//
// Going down refuses while a user keeps an account password: no secret is dropped silently.
export async function up(db: Kysely<unknown>): Promise<void> {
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

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM qpanel.ssh_user WHERE id_password_secret IS NOT NULL) THEN
        RAISE EXCEPTION 'an SSH user keeps an account password: remove it first';
      END IF;
    END
    $$;

    DROP TRIGGER ssh_user_delete_secrets ON qpanel.ssh_user;
    DROP FUNCTION qpanel.delete_ssh_user_secrets();
    ALTER TABLE qpanel.ssh_user DROP COLUMN shell, DROP COLUMN notes, DROP COLUMN id_password_secret;
  `.execute(db)
}
