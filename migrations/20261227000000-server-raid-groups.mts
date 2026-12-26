import { type Kysely, sql } from 'kysely'

// The RAID groups of a server, any number of them, each made by a controller (hardware) or by the operating system
// (software), at one level, in the order given (`position`). A group goes with its server.
//
// A disk is in one group or in none. A group's disks go with it. A disk's place (`position`) counts within its group, or among
// the server's disks that are in none, which is why the unique constraint treats two nulls as the same.
//
// That a disk's group is one of its own server, and how many disks a level needs, are the service's rules, not the schema's.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.raid_kind AS ENUM ('hardware', 'software');
    CREATE TYPE qpanel.raid_level AS ENUM ('raid0', 'raid1', 'raid5', 'raid6', 'raid10', 'raid50', 'raid60');

    CREATE TABLE qpanel.server_raid_group (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      id_server uuid NOT NULL,
      position integer NOT NULL,
      kind qpanel.raid_kind NOT NULL,
      level qpanel.raid_level NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT server_raid_group_id_server_position_unique UNIQUE (id_server, position),
      CONSTRAINT server_raid_group_position_not_negative CHECK (position >= 0),
      CONSTRAINT id_server FOREIGN KEY (id_server) REFERENCES qpanel.server (id) ON DELETE CASCADE
    );
    CREATE TRIGGER server_raid_group_set_updated_at BEFORE UPDATE ON qpanel.server_raid_group
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();

    ALTER TABLE qpanel.server_disk
      ADD COLUMN id_raid_group uuid,
      ADD CONSTRAINT id_raid_group FOREIGN KEY (id_raid_group) REFERENCES qpanel.server_raid_group (id) ON DELETE CASCADE,
      DROP CONSTRAINT server_disk_id_server_position_unique,
      ADD CONSTRAINT server_disk_id_server_id_raid_group_position_unique
        UNIQUE NULLS NOT DISTINCT (id_server, id_raid_group, position);
    CREATE INDEX server_disk_id_raid_group_idx ON qpanel.server_disk (id_raid_group);
  `.execute(db)
}

// Keeps every disk and loses the groups: the disks of a server are numbered again, those in no group first.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server_disk
      DROP CONSTRAINT id_raid_group,
      DROP CONSTRAINT server_disk_id_server_id_raid_group_position_unique;

    UPDATE qpanel.server_disk AS disk
    SET position = numbered.position
    FROM (
      SELECT d.id, row_number() OVER (PARTITION BY d.id_server ORDER BY g.position NULLS FIRST, d.position) - 1 AS position
      FROM qpanel.server_disk AS d
      LEFT JOIN qpanel.server_raid_group AS g ON g.id = d.id_raid_group
    ) AS numbered
    WHERE numbered.id = disk.id;

    ALTER TABLE qpanel.server_disk
      DROP COLUMN id_raid_group,
      ADD CONSTRAINT server_disk_id_server_position_unique UNIQUE (id_server, position);

    DROP TABLE qpanel.server_raid_group;
    DROP TYPE qpanel.raid_level;
    DROP TYPE qpanel.raid_kind;
  `.execute(db)
}
