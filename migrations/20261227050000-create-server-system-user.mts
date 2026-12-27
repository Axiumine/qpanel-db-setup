import { type Kysely, sql } from 'kysely'

// The accounts of a server's operating system (parent ADR-110), a list of their own apart from its SSH users: a name, unique
// on the server, case included, and optionally the shell the account runs, a note and its password. The password is a
// `secret` row that goes with its user, also when the delete cascades from the server.
//
// Not `system_user`: that is a reserved word, and an unquoted `FROM system_user` reads the session's user, not a table.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.server_system_user (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      username text NOT NULL,
      shell text,
      notes text,
      id_password_secret uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_system_user_id_server_username_unique UNIQUE (id_server, username),
      CONSTRAINT server_system_user_id_password_secret_unique UNIQUE (id_password_secret),
      CONSTRAINT server_system_user_username CHECK (username ~ '^[A-Za-z0-9_][A-Za-z0-9_.@\\\\$-]{0,127}$'),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE,
      CONSTRAINT id_password_secret FOREIGN KEY (id_password_secret) REFERENCES qpanel.secret (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER server_system_user_set_updated_at BEFORE UPDATE ON qpanel.server_system_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.delete_server_system_user_secrets() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.secret WHERE id = OLD.id_password_secret;
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER server_system_user_delete_secrets AFTER DELETE ON qpanel.server_system_user
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_server_system_user_secrets();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // The rows go first, so that their secrets go with them.
  await sql`
    DELETE FROM qpanel.server_system_user;
    DROP TABLE qpanel.server_system_user;
    DROP FUNCTION qpanel.delete_server_system_user_secrets();
  `.execute(db)
}
