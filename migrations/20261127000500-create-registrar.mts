import { type Kysely, sql } from 'kysely'

// The icon is optional, a PNG, JPEG or WebP of at most 128 KB, stored in the row (no SVG: script risk).
// Both icon columns are set, or neither.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.registrar (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name text NOT NULL,
      website_url text,
      icon_mime text,
      icon_bytes bytea,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT registrar_name_unique UNIQUE (name),
      CONSTRAINT registrar_icon_mime_allowed CHECK (icon_mime IN ('image/png', 'image/jpeg', 'image/webp')),
      CONSTRAINT registrar_icon_size_limit CHECK (octet_length(icon_bytes) <= 131072),
      CONSTRAINT registrar_icon_both_or_none CHECK ((icon_mime IS NULL) = (icon_bytes IS NULL))
    );
    CREATE TRIGGER registrar_set_updated_at BEFORE UPDATE ON qpanel.registrar
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.registrar;
  `.execute(db)
}
