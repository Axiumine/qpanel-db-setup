import { type Kysely, sql } from 'kysely'

// What else is known of a server's machine, every item optional: its model, whether its CPU is a virtual or a physical one, the
// model of the CPU, the model of each disk, and its network cards.
//
// `cpu_count` is the number of virtual CPUs of a virtual one, and the number of sockets of a physical one, which says its cores
// and threads too (each per socket). A server has one CPU model: no machine mixes two. An NVMe disk can say its PCIe
// generation and a SATA one its link speed, no other disk either. A network card is a number of ports of one speed, in the order
// given (`position`); they go with their server. Speeds are in megabits a second.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.cpu_kind AS ENUM ('virtual', 'physical');

    ALTER TABLE qpanel.server
      ADD COLUMN model text,
      ADD COLUMN cpu_kind qpanel.cpu_kind,
      ADD COLUMN cpu_model text,
      ADD COLUMN cpu_cores integer,
      ADD COLUMN cpu_threads integer,
      ADD CONSTRAINT server_model_length CHECK (char_length(model) BETWEEN 1 AND 100),
      ADD CONSTRAINT server_cpu_model_length CHECK (char_length(cpu_model) BETWEEN 1 AND 100),
      ADD CONSTRAINT server_cpu_cores_positive CHECK (cpu_cores > 0),
      ADD CONSTRAINT server_cpu_threads_positive CHECK (cpu_threads > 0),
      ADD CONSTRAINT server_cpu_physical_complete
        CHECK (cpu_kind IS DISTINCT FROM 'physical' OR num_nulls(cpu_count, cpu_cores, cpu_threads) = 0),
      ADD CONSTRAINT server_cpu_cores_physical_only
        CHECK (cpu_kind IS NOT DISTINCT FROM 'physical' OR num_nonnulls(cpu_cores, cpu_threads) = 0);

    ALTER TABLE qpanel.server_disk
      ADD COLUMN model text,
      ADD COLUMN nvme_gen integer,
      ADD COLUMN sata_speed_mbps integer,
      ADD CONSTRAINT server_disk_model_length CHECK (char_length(model) BETWEEN 1 AND 100),
      ADD CONSTRAINT server_disk_nvme_gen_positive CHECK (nvme_gen > 0),
      ADD CONSTRAINT server_disk_sata_speed_mbps_positive CHECK (sata_speed_mbps > 0),
      ADD CONSTRAINT server_disk_nvme_gen_nvme_only CHECK (nvme_gen IS NULL OR technology = 'nvme'),
      ADD CONSTRAINT server_disk_sata_speed_sata_only CHECK (sata_speed_mbps IS NULL OR technology = 'sata');

    CREATE TABLE qpanel.server_network_card (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      position integer NOT NULL,
      ports integer NOT NULL,
      speed_mbps integer NOT NULL,
      model text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_network_card_id_server_position_unique UNIQUE (id_server, position),
      CONSTRAINT server_network_card_position_not_negative CHECK (position >= 0),
      CONSTRAINT server_network_card_ports_positive CHECK (ports > 0),
      CONSTRAINT server_network_card_speed_mbps_positive CHECK (speed_mbps > 0),
      CONSTRAINT server_network_card_model_length CHECK (char_length(model) BETWEEN 1 AND 100),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE
    );
    CREATE TRIGGER server_network_card_set_updated_at BEFORE UPDATE ON qpanel.server_network_card
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.server_network_card;
    ALTER TABLE qpanel.server_disk
      DROP CONSTRAINT server_disk_sata_speed_sata_only,
      DROP CONSTRAINT server_disk_nvme_gen_nvme_only,
      DROP COLUMN sata_speed_mbps,
      DROP COLUMN nvme_gen,
      DROP COLUMN model;
    ALTER TABLE qpanel.server
      DROP CONSTRAINT server_cpu_cores_physical_only,
      DROP CONSTRAINT server_cpu_physical_complete,
      DROP COLUMN cpu_threads,
      DROP COLUMN cpu_cores,
      DROP COLUMN cpu_model,
      DROP COLUMN cpu_kind,
      DROP COLUMN model;
    DROP TYPE qpanel.cpu_kind;
  `.execute(db)
}
