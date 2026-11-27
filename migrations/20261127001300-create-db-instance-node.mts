import { type Kysely, sql } from 'kysely'

// One instance may span several servers and datacenters. A datacenter that still hosts a node cannot be
// deleted (restrict). `node_role` is free text: the role catalogue per engine lives in qpanel-common.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.db_instance_node (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_db_instance uuid NOT NULL,
      id_datacenter uuid NOT NULL,
      host text NOT NULL,
      port integer NOT NULL,
      node_role text,
      position integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT db_instance_node_port_range CHECK (port BETWEEN 1 AND 65535),
      CONSTRAINT id_db_instance FOREIGN KEY (id_db_instance) REFERENCES qpanel.db_instance (id) ON DELETE CASCADE,
      CONSTRAINT id_datacenter FOREIGN KEY (id_datacenter) REFERENCES qpanel.datacenter (id) ON DELETE RESTRICT
    );
    CREATE INDEX db_instance_node_id_db_instance_idx ON qpanel.db_instance_node (id_db_instance);
    CREATE INDEX db_instance_node_id_datacenter_idx ON qpanel.db_instance_node (id_datacenter);
    CREATE TRIGGER db_instance_node_set_updated_at BEFORE UPDATE ON qpanel.db_instance_node
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.db_instance_node;
  `.execute(db)
}
