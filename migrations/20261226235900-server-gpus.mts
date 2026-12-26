import { type Kysely, sql } from 'kysely'

// The GPU models are a list of their own, kept in the settings: a model name, unique ignoring case.
//
// A server has any number of them, one row per model with how many of that model it holds, in the order given
// (`position`). The rows go with their server; a model a server still has cannot be deleted (restrict).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.gpu (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name qpanel.citext NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT gpu_name_unique UNIQUE (name)
    );
    CREATE TRIGGER gpu_set_updated_at BEFORE UPDATE ON qpanel.gpu
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();

    CREATE TABLE qpanel.server_gpu (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      id_gpu uuid NOT NULL,
      position integer NOT NULL,
      quantity integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_gpu_id_server_id_gpu_unique UNIQUE (id_server, id_gpu),
      CONSTRAINT server_gpu_id_server_position_unique UNIQUE (id_server, position),
      CONSTRAINT server_gpu_position_not_negative CHECK (position >= 0),
      CONSTRAINT server_gpu_quantity_positive CHECK (quantity > 0),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE,
      CONSTRAINT id_gpu FOREIGN KEY (id_gpu) REFERENCES qpanel.gpu (id) ON DELETE RESTRICT
    );
    CREATE INDEX server_gpu_id_gpu_idx ON qpanel.server_gpu (id_gpu);
    CREATE TRIGGER server_gpu_set_updated_at BEFORE UPDATE ON qpanel.server_gpu
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.server_gpu;
    DROP TABLE qpanel.gpu;
  `.execute(db)
}
