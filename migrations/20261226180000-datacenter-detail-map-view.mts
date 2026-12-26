import { type Kysely, sql } from 'kysely'

// Where the admin left the map of one datacenter, on the page of that datacenter: its centre and zoom level.
//
// A table of its own and not columns of `datacenter`: the view is saved after every move of the map, which must not change
// when the datacenter itself was last changed (`datacenter.updated_at`). One row at most per datacenter, by the primary key,
// and it goes with its datacenter.
//
// A view is of the place the datacenter was at: when its coordinates change, the trigger drops the view, so the map opens on
// the new place and not on the old one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.datacenter_detail_map_view (
      id_datacenter uuid PRIMARY KEY,
      latitude double precision NOT NULL,
      longitude double precision NOT NULL,
      zoom smallint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT datacenter_detail_map_view_latitude_range CHECK (latitude BETWEEN -90 AND 90),
      CONSTRAINT datacenter_detail_map_view_longitude_range CHECK (longitude BETWEEN -180 AND 180),
      CONSTRAINT datacenter_detail_map_view_zoom_range CHECK (zoom BETWEEN 0 AND 19),
      CONSTRAINT id_datacenter FOREIGN KEY (id_datacenter) REFERENCES qpanel.datacenter (id) ON DELETE CASCADE
    );
    CREATE TRIGGER datacenter_detail_map_view_set_updated_at BEFORE UPDATE ON qpanel.datacenter_detail_map_view
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
    CREATE FUNCTION qpanel.forget_datacenter_detail_map_view() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM qpanel.datacenter_detail_map_view WHERE id_datacenter = OLD.id;
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER datacenter_forget_detail_map_view AFTER UPDATE OF latitude, longitude ON qpanel.datacenter
      FOR EACH ROW WHEN (OLD.latitude IS DISTINCT FROM NEW.latitude OR OLD.longitude IS DISTINCT FROM NEW.longitude)
      EXECUTE FUNCTION qpanel.forget_datacenter_detail_map_view();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER datacenter_forget_detail_map_view ON qpanel.datacenter;
    DROP TABLE qpanel.datacenter_detail_map_view;
    DROP FUNCTION qpanel.forget_datacenter_detail_map_view();
  `.execute(db)
}
