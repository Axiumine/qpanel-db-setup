import { type Kysely, sql } from 'kysely'

// A datacenter provider may have a logo and a colour of its own, both optional.
//
// The logo is stored in the row with the rules of a registrar's icon: a PNG, JPEG or WebP of at most 128 KB (no SVG: script
// risk), and both columns set or neither. The colour is the one the datacenter map draws the provider's datacenters in, as
// `#rrggbb` in lower case, which is what a colour input of a browser gives.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.datacenter_provider
      ADD COLUMN logo_mime text,
      ADD COLUMN logo_bytes bytea,
      ADD COLUMN color text,
      ADD CONSTRAINT datacenter_provider_logo_mime_allowed CHECK (logo_mime IN ('image/png', 'image/jpeg', 'image/webp')),
      ADD CONSTRAINT datacenter_provider_logo_size_limit CHECK (octet_length(logo_bytes) <= 131072),
      ADD CONSTRAINT datacenter_provider_logo_both_or_none CHECK ((logo_mime IS NULL) = (logo_bytes IS NULL)),
      ADD CONSTRAINT datacenter_provider_color_hex CHECK (color ~ '^#[0-9a-f]{6}$');
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.datacenter_provider
      DROP CONSTRAINT datacenter_provider_color_hex,
      DROP CONSTRAINT datacenter_provider_logo_both_or_none,
      DROP CONSTRAINT datacenter_provider_logo_size_limit,
      DROP CONSTRAINT datacenter_provider_logo_mime_allowed,
      DROP COLUMN color,
      DROP COLUMN logo_bytes,
      DROP COLUMN logo_mime;
  `.execute(db)
}
