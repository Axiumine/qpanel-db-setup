import { type Kysely, sql } from 'kysely'

// The web app renders `website_url` as a link, and a `javascript:` or `data:` address in a link is a script. The service
// refuses any address that is not an absolute `http` or `https` URL; this constraint is the same rule one layer down, so a
// row written some other way (a restore, a script, a later service) cannot put one in. The scheme is matched in either
// case, as the service does (`HTTPS://x.example` parses as https), and something must follow `//`. A blank is `NULL`.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.registrar
      ADD CONSTRAINT registrar_website_url_scheme CHECK (website_url ~* '^https?://.');
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.registrar DROP CONSTRAINT registrar_website_url_scheme;
  `.execute(db)
}
