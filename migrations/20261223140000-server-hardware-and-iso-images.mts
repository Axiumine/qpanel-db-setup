import { type Kysely, sql } from 'kysely'

// What is known of a server's machine and of what it costs, every item optional: CPUs, RAM, the price of a month in euro
// cents (EUR is the only currency, ADR-019), how many months a renewal covers, and the ISO image it was installed from.
//
// The ISO images are a list of their own, kept in the settings: a name, unique ignoring case, and a picture with the same
// rules as a registrar's icon. An image a server still names cannot be deleted (restrict).
//
// A server has any number of disks, each a size and a technology, in the order given (`position`). They go with their
// server.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.disk_technology AS ENUM ('hdd', 'sata', 'nvme');

    CREATE TABLE qpanel.iso_image (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name qpanel.citext NOT NULL,
      image_mime text,
      image_bytes bytea,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT iso_image_name_unique UNIQUE (name),
      CONSTRAINT iso_image_image_mime_allowed CHECK (image_mime IN ('image/png', 'image/jpeg', 'image/webp')),
      CONSTRAINT iso_image_image_size_limit CHECK (octet_length(image_bytes) <= 131072),
      CONSTRAINT iso_image_image_both_or_none CHECK ((image_mime IS NULL) = (image_bytes IS NULL))
    );
    CREATE TRIGGER iso_image_set_updated_at BEFORE UPDATE ON qpanel.iso_image
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();

    ALTER TABLE qpanel.server
      ADD COLUMN cpu_count integer,
      ADD COLUMN ram_gb integer,
      ADD COLUMN monthly_price_cents integer,
      ADD COLUMN renewal_months integer,
      ADD COLUMN id_iso_image uuid,
      ADD CONSTRAINT server_cpu_count_positive CHECK (cpu_count > 0),
      ADD CONSTRAINT server_ram_gb_positive CHECK (ram_gb > 0),
      ADD CONSTRAINT server_monthly_price_cents_not_negative CHECK (monthly_price_cents >= 0),
      ADD CONSTRAINT server_renewal_months_allowed CHECK (renewal_months IN (1, 2, 4, 6, 12, 24, 36, 48)),
      ADD CONSTRAINT id_iso_image FOREIGN KEY (id_iso_image) REFERENCES qpanel.iso_image (id) ON DELETE RESTRICT;
    CREATE INDEX server_id_iso_image_idx ON qpanel.server (id_iso_image);

    CREATE TABLE qpanel.server_disk (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      position integer NOT NULL,
      size_gb integer NOT NULL,
      technology qpanel.disk_technology NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_disk_id_server_position_unique UNIQUE (id_server, position),
      CONSTRAINT server_disk_position_not_negative CHECK (position >= 0),
      CONSTRAINT server_disk_size_gb_positive CHECK (size_gb > 0),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE
    );
    CREATE TRIGGER server_disk_set_updated_at BEFORE UPDATE ON qpanel.server_disk
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.server_disk;
    DROP INDEX qpanel.server_id_iso_image_idx;
    ALTER TABLE qpanel.server
      DROP CONSTRAINT id_iso_image,
      DROP COLUMN id_iso_image,
      DROP COLUMN renewal_months,
      DROP COLUMN monthly_price_cents,
      DROP COLUMN ram_gb,
      DROP COLUMN cpu_count;
    DROP TABLE qpanel.iso_image;
    DROP TYPE qpanel.disk_technology;
  `.execute(db)
}
