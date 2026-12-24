import { type Kysely, sql } from 'kysely'

// A node of a database instance runs on a server, which it names (`id_server`). What it listens on is a list of its own, in the
// order given (`position`), each entry a host and a port, both optional: a missing one is the default (the server's address, the
// engine's port), so a change of the server's address reaches the node. A node with no entry listens on the defaults alone. A
// server a node runs on cannot be deleted (restrict), and the entries go with their node.
//
// `id_server` is nullable for the nodes written before this one, whose host and port move to the list as its first entry.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.db_instance_node_address (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_db_instance_node uuid NOT NULL,
      position integer NOT NULL,
      host text,
      port integer,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT db_instance_node_address_node_position_unique UNIQUE (id_db_instance_node, position),
      CONSTRAINT db_instance_node_address_position_not_negative CHECK (position >= 0),
      CONSTRAINT db_instance_node_address_port_range CHECK (port BETWEEN 1 AND 65535),
      CONSTRAINT id_db_instance_node FOREIGN KEY (id_db_instance_node) REFERENCES qpanel.db_instance_node (id) ON DELETE CASCADE
    );
    CREATE TRIGGER db_instance_node_address_set_updated_at BEFORE UPDATE ON qpanel.db_instance_node_address
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    INSERT INTO qpanel.db_instance_node_address (id_db_instance_node, position, host, port)
      SELECT id, 0, host, port FROM qpanel.db_instance_node;
    ALTER TABLE qpanel.db_instance_node
      DROP CONSTRAINT db_instance_node_port_range,
      DROP COLUMN host,
      DROP COLUMN port,
      ADD COLUMN id_server uuid,
      ADD CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE RESTRICT;
    CREATE INDEX db_instance_node_id_server_idx ON qpanel.db_instance_node (id_server);
  `.execute(db)
}

// A node gets back the host and the port of its first entry. A default is written as what it stood for: the server's name, and
// the port of the engine. A node with no host written and no server, which the schema allows and the services never write, gets
// `localhost`: the old columns take no null.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.db_instance_node ADD COLUMN host text, ADD COLUMN port integer;
    UPDATE qpanel.db_instance_node AS node SET
      host = coalesce(
        (SELECT address.host FROM qpanel.db_instance_node_address AS address
          WHERE address.id_db_instance_node = node.id ORDER BY address.position LIMIT 1),
        (SELECT server.name::text FROM qpanel.server AS server WHERE server.id = node.id_server),
        'localhost'
      ),
      port = coalesce(
        (SELECT address.port FROM qpanel.db_instance_node_address AS address
          WHERE address.id_db_instance_node = node.id ORDER BY address.position LIMIT 1),
        (SELECT CASE instance.engine WHEN 'mongodb' THEN 27017 WHEN 'redis' THEN 6379 WHEN 'postgres' THEN 5432 ELSE 3306 END
          FROM qpanel.db_instance AS instance WHERE instance.id = node.id_db_instance)
      );
    ALTER TABLE qpanel.db_instance_node
      ALTER COLUMN host SET NOT NULL,
      ALTER COLUMN port SET NOT NULL,
      ADD CONSTRAINT db_instance_node_port_range CHECK (port BETWEEN 1 AND 65535),
      DROP CONSTRAINT id_server,
      DROP COLUMN id_server;
    DROP TABLE qpanel.db_instance_node_address;
  `.execute(db)
}
