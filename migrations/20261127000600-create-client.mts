import { type Kysely, sql } from 'kysely'

// Only `legal_name` is required: a client is created with what is known and completed later. The Italian
// fields keep their English names: `vat_number` is the partita IVA, `tax_code` the codice fiscale, `pec` the
// certified email and `sdi_code` the e-invoicing recipient code. A client that holds domains is archived
// (`archived_at`), never deleted: domain.id_client restricts the delete.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.client (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      legal_name text NOT NULL,
      trading_name text,
      vat_number text,
      tax_code text,
      address_line text,
      postal_code text,
      city text,
      province text,
      country_code char(2),
      email text,
      phone text,
      pec text,
      sdi_code text,
      billing_email text,
      billing_address_line text,
      billing_postal_code text,
      billing_city text,
      billing_province text,
      billing_country_code char(2),
      iban text,
      contact_name text,
      contact_phone text,
      contact_email text,
      archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT client_country_code_format CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT client_billing_country_code_format CHECK (billing_country_code ~ '^[A-Z]{2}$')
    );
    CREATE TRIGGER client_set_updated_at BEFORE UPDATE ON qpanel.client
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.client;
  `.execute(db)
}
