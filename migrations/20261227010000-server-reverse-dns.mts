import { type Kysely, sql } from 'kysely'

// The reverse DNS name of a server's public address, kept for the addresses that have one, one row per address.
//
// Which addresses are public is the server's lists to say (`public_ipv4`, `public_ipv6`), and a list is no target for a
// foreign key: the service writes a name for an address the server holds only, and a trigger drops it when the address leaves
// its list, as a cascade would. The rows go with their server. A name is not unique: several addresses can answer to one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.server_reverse_dns (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      address inet NOT NULL,
      name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_reverse_dns_id_server_address_unique UNIQUE (id_server, address),
      CONSTRAINT server_reverse_dns_name_length CHECK (char_length(name) BETWEEN 1 AND 253),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE
    );
    CREATE TRIGGER server_reverse_dns_set_updated_at BEFORE UPDATE ON qpanel.server_reverse_dns
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();

    CREATE FUNCTION qpanel.delete_unheld_reverse_dns() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.server_reverse_dns
        WHERE id_server = NEW.id AND NOT address = ANY (NEW.public_ipv4 || NEW.public_ipv6);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER server_delete_unheld_reverse_dns AFTER UPDATE OF public_ipv4, public_ipv6 ON qpanel.server
      FOR EACH ROW EXECUTE FUNCTION qpanel.delete_unheld_reverse_dns();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER server_delete_unheld_reverse_dns ON qpanel.server;
    DROP FUNCTION qpanel.delete_unheld_reverse_dns();
    DROP TABLE qpanel.server_reverse_dns;
  `.execute(db)
}
