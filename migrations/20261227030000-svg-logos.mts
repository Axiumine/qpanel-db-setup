import { type Kysely, sql } from 'kysely'

// A picture the admin uploads (a registrar's icon, a datacenter provider's logo, an ISO image's picture) may be an SVG too.
// ⚠️ An SVG can carry script, so a client draws these columns through an <img> only, which runs none. Going down drops the SVG
// ones: the narrower rule would refuse their rows.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.registrar
      DROP CONSTRAINT registrar_icon_mime_allowed,
      ADD CONSTRAINT registrar_icon_mime_allowed
        CHECK (icon_mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'));
  `.execute(db)
  await sql`
    ALTER TABLE qpanel.datacenter_provider
      DROP CONSTRAINT datacenter_provider_logo_mime_allowed,
      ADD CONSTRAINT datacenter_provider_logo_mime_allowed
        CHECK (logo_mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'));
  `.execute(db)
  await sql`
    ALTER TABLE qpanel.iso_image
      DROP CONSTRAINT iso_image_image_mime_allowed,
      ADD CONSTRAINT iso_image_image_mime_allowed
        CHECK (image_mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE qpanel.registrar SET icon_mime = NULL, icon_bytes = NULL WHERE icon_mime = 'image/svg+xml';`.execute(db)
  await sql`
    UPDATE qpanel.datacenter_provider SET logo_mime = NULL, logo_bytes = NULL WHERE logo_mime = 'image/svg+xml';
  `.execute(db)
  await sql`UPDATE qpanel.iso_image SET image_mime = NULL, image_bytes = NULL WHERE image_mime = 'image/svg+xml';`.execute(db)

  await sql`
    ALTER TABLE qpanel.registrar
      DROP CONSTRAINT registrar_icon_mime_allowed,
      ADD CONSTRAINT registrar_icon_mime_allowed CHECK (icon_mime IN ('image/png', 'image/jpeg', 'image/webp'));
  `.execute(db)
  await sql`
    ALTER TABLE qpanel.datacenter_provider
      DROP CONSTRAINT datacenter_provider_logo_mime_allowed,
      ADD CONSTRAINT datacenter_provider_logo_mime_allowed CHECK (logo_mime IN ('image/png', 'image/jpeg', 'image/webp'));
  `.execute(db)
  await sql`
    ALTER TABLE qpanel.iso_image
      DROP CONSTRAINT iso_image_image_mime_allowed,
      ADD CONSTRAINT iso_image_image_mime_allowed CHECK (image_mime IN ('image/png', 'image/jpeg', 'image/webp'));
  `.execute(db)
}
