import { type Kysely, sql } from 'kysely'

// LAN websites (parent ADR-111): a domain of a second kind, on the owner's own network. It has no registrar, no expiry, no
// price and no invoicing, and it may belong to no client. A public domain keeps every rule it had: the two CHECKs hold them
// now that the columns take NULL. Existing rows are public.
//
// `down` refuses while a LAN website exists, so that nothing typed is dropped silently.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.domain_kind AS ENUM ('public', 'lan');

    ALTER TABLE qpanel.domain
      ADD COLUMN kind qpanel.domain_kind NOT NULL DEFAULT 'public',
      ALTER COLUMN id_registrar DROP NOT NULL,
      ALTER COLUMN id_client DROP NOT NULL,
      ALTER COLUMN expires_on DROP NOT NULL,
      ALTER COLUMN price_cents DROP NOT NULL,
      ALTER COLUMN invoice_frequency DROP NOT NULL,
      ALTER COLUMN payment_terms_days DROP NOT NULL,
      ADD CONSTRAINT domain_public_is_complete CHECK (
        kind <> 'public'
        OR num_nulls(id_registrar, id_client, expires_on, price_cents, invoice_frequency, payment_terms_days) = 0
      ),
      ADD CONSTRAINT domain_lan_is_not_billed CHECK (
        kind <> 'lan'
        OR (num_nonnulls(id_registrar, expires_on, price_cents, invoice_frequency, payment_terms_days) = 0 AND NOT auto_renew)
      );
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM qpanel.domain WHERE kind = 'lan') THEN
        RAISE EXCEPTION 'a LAN website exists: delete it first';
      END IF;
    END
    $$;

    ALTER TABLE qpanel.domain
      DROP CONSTRAINT domain_public_is_complete,
      DROP CONSTRAINT domain_lan_is_not_billed,
      DROP COLUMN kind,
      ALTER COLUMN id_registrar SET NOT NULL,
      ALTER COLUMN id_client SET NOT NULL,
      ALTER COLUMN expires_on SET NOT NULL,
      ALTER COLUMN price_cents SET NOT NULL,
      ALTER COLUMN invoice_frequency SET NOT NULL,
      ALTER COLUMN payment_terms_days SET NOT NULL;

    DROP TYPE qpanel.domain_kind;
  `.execute(db)
}
