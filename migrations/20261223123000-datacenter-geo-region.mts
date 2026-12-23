import { type Kysely, sql } from 'kysely'

// Where a datacenter is in the world, and how the admin left the map that shows them.
//
// `geo_region` is the name OpenStreetMap gives the place, with its `latitude` and `longitude`: the three are set together or
// not at all. It stands beside the free-text `region` (fsn1, rack 3), and a datacenter has at least one of the two. That last
// rule is `NOT VALID`: a row written before this migration may have neither, so it is checked on every insert and update from
// now on and not on the rows already there, which are asked for one the next time they are saved.
//
// `datacenter_map_view` holds the centre and the zoom level the map was last left at. One row at most, by the primary key,
// as for `email_change`, and it goes with its admin.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.datacenter
      ADD COLUMN geo_region text,
      ADD COLUMN latitude double precision,
      ADD COLUMN longitude double precision,
      ADD CONSTRAINT datacenter_geo_complete CHECK (num_nonnulls(geo_region, latitude, longitude) IN (0, 3)),
      ADD CONSTRAINT datacenter_latitude_range CHECK (latitude BETWEEN -90 AND 90),
      ADD CONSTRAINT datacenter_longitude_range CHECK (longitude BETWEEN -180 AND 180),
      ADD CONSTRAINT datacenter_region_required CHECK (region IS NOT NULL OR geo_region IS NOT NULL) NOT VALID;
    CREATE TABLE qpanel.datacenter_map_view (
      id_admin smallint PRIMARY KEY DEFAULT 1,
      latitude double precision NOT NULL,
      longitude double precision NOT NULL,
      zoom smallint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT datacenter_map_view_latitude_range CHECK (latitude BETWEEN -90 AND 90),
      CONSTRAINT datacenter_map_view_longitude_range CHECK (longitude BETWEEN -180 AND 180),
      CONSTRAINT datacenter_map_view_zoom_range CHECK (zoom BETWEEN 0 AND 19),
      CONSTRAINT id_admin FOREIGN KEY (id_admin) REFERENCES qpanel.admin (id) ON DELETE CASCADE
    );
    CREATE TRIGGER datacenter_map_view_set_updated_at BEFORE UPDATE ON qpanel.datacenter_map_view
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.datacenter_map_view;
    ALTER TABLE qpanel.datacenter
      DROP CONSTRAINT datacenter_region_required,
      DROP CONSTRAINT datacenter_longitude_range,
      DROP CONSTRAINT datacenter_latitude_range,
      DROP CONSTRAINT datacenter_geo_complete,
      DROP COLUMN longitude,
      DROP COLUMN latitude,
      DROP COLUMN geo_region;
  `.execute(db)
}
