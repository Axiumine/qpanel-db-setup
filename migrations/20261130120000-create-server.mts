import { type Kysely, sql } from 'kysely'

// Servers are the machines of a datacenter that services run on. A server's name is unique within its datacenter,
// ignoring case (`citext`). A datacenter that still has a server, and a server a service still runs on, cannot be deleted
// (restrict).
//
// A service may name its server and the address it listens on there: `localhost`, an IPv4 or an IPv6 address, and only
// with a server. When server, host and port are all set they are unique together. The unique index compares the address
// as `inet`, so two spellings of one address are one, and reads `localhost` as `127.0.0.1`; a row that lacks one of the
// three is never a duplicate, because NULLs are distinct. `service_host_address` keeps out the text `inet` would refuse
// and the one thing it takes that is not an address, a netmask. The index also serves the foreign key.
//
// A subdomain's label needs no change: the domain itself, written `@`, is a label like another, and
// `subdomain_id_domain_label_unique` already allows one per domain.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.server (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_datacenter uuid NOT NULL,
      name qpanel.citext NOT NULL,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_id_datacenter_name_unique UNIQUE (id_datacenter, name),
      CONSTRAINT id_datacenter FOREIGN KEY (id_datacenter) REFERENCES qpanel.datacenter (id) ON DELETE RESTRICT
    );
    CREATE TRIGGER server_set_updated_at BEFORE UPDATE ON qpanel.server
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    ALTER TABLE qpanel.service
      ADD COLUMN id_server uuid,
      ADD COLUMN host text,
      ADD CONSTRAINT service_host_address
        CHECK (host = 'localhost' OR (pg_input_is_valid(host, 'inet') AND strpos(host, '/') = 0)),
      ADD CONSTRAINT service_host_needs_server CHECK (host IS NULL OR id_server IS NOT NULL),
      ADD CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE RESTRICT;
    CREATE UNIQUE INDEX service_id_server_host_port_unique ON qpanel.service
      (id_server, ((CASE host WHEN 'localhost' THEN '127.0.0.1' ELSE host END)::inet), port);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX qpanel.service_id_server_host_port_unique;
    ALTER TABLE qpanel.service
      DROP CONSTRAINT id_server,
      DROP CONSTRAINT service_host_needs_server,
      DROP CONSTRAINT service_host_address,
      DROP COLUMN host,
      DROP COLUMN id_server;
    DROP TABLE qpanel.server;
  `.execute(db)
}
