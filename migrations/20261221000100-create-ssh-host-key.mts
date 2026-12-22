import { type Kysely, sql } from 'kysely'

// The public keys the SSH daemon of a server identifies itself with, for `known_hosts`: one line `<type> <base64>` each, with
// no comment, the same key once on a server. A host key is public, so it is no `secret` row. The length is bounded to what
// the index of the unique constraint can hold, which is more than an 8192-bit RSA key takes.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.ssh_host_key (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      public_key text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_host_key_id_server_public_key_unique UNIQUE (id_server, public_key),
      CONSTRAINT ssh_host_key_public_key
        CHECK (public_key ~ '^[a-z][a-z0-9@._-]{1,63} [A-Za-z0-9+/]+={0,2}$' AND length(public_key) <= 2048),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE
    );
    CREATE TRIGGER ssh_host_key_set_updated_at BEFORE UPDATE ON qpanel.ssh_host_key
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.ssh_host_key;
  `.execute(db)
}
