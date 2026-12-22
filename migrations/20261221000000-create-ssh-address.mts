import { type Kysely, sql } from 'kysely'

// The other addresses the SSH daemon of a server answers on, beside `ssh_access.host`, which stays the main one: eight at
// most, in the order of `position`, `0` first. Each has a label, unique on its server, and its own host and port, held to the
// rules of `ssh_access`. A position is unique for its server, checked at the end of the transaction, so that the list can be
// reordered. The addresses hang off `ssh_access` and not off `server`: a server without SSH access has none, and they go
// with it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.ssh_address (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      position integer NOT NULL,
      label text NOT NULL,
      host text NOT NULL,
      port integer NOT NULL DEFAULT 22,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ssh_address_id_server_position_unique UNIQUE (id_server, position) DEFERRABLE INITIALLY DEFERRED,
      CONSTRAINT ssh_address_id_server_label_unique UNIQUE (id_server, label),
      CONSTRAINT ssh_address_position_range CHECK (position BETWEEN 0 AND 7),
      CONSTRAINT ssh_address_host CHECK (host ~ '^[a-z0-9:.][a-z0-9:.-]{0,252}$'),
      CONSTRAINT ssh_address_port_range CHECK (port BETWEEN 1 AND 65535),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.ssh_access (id_server) ON DELETE CASCADE
    );
    CREATE TRIGGER ssh_address_set_updated_at BEFORE UPDATE ON qpanel.ssh_address
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.ssh_address;
  `.execute(db)
}
