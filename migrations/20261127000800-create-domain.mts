import { type Kysely, sql } from 'kysely'

// `name` is citext, so uniqueness and lookups ignore case, and the CHECK keeps it lower case in the A-label
// form (punycode for an IDN); the UI shows the U-label. Both foreign keys restrict: a registrar or a client
// that still has domains cannot be deleted. Every column but `notes` is required. `name::text` is explicit
// because `citext = text` would otherwise pick an operator by implicit cast.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE qpanel.domain (
      id uuid PRIMARY KEY DEFAULT uuidv7(),
      name qpanel.citext NOT NULL,
      id_registrar uuid NOT NULL,
      id_client uuid NOT NULL,
      expires_on date NOT NULL,
      annual_fee_cents integer NOT NULL,
      currency char(3) NOT NULL DEFAULT 'EUR',
      auto_renew boolean NOT NULL DEFAULT false,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT domain_name_unique UNIQUE (name),
      CONSTRAINT domain_name_lower_case CHECK (name::text = lower(name::text)),
      CONSTRAINT domain_annual_fee_cents_not_negative CHECK (annual_fee_cents >= 0),
      CONSTRAINT domain_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
      CONSTRAINT id_registrar FOREIGN KEY (id_registrar) REFERENCES qpanel.registrar (id) ON DELETE RESTRICT,
      CONSTRAINT id_client FOREIGN KEY (id_client) REFERENCES qpanel.client (id) ON DELETE RESTRICT
    );
    CREATE INDEX domain_id_registrar_idx ON qpanel.domain (id_registrar);
    CREATE INDEX domain_id_client_idx ON qpanel.domain (id_client);
    CREATE TRIGGER domain_set_updated_at BEFORE UPDATE ON qpanel.domain
      FOR EACH ROW EXECUTE FUNCTION qpanel.set_updated_at();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE qpanel.domain;
  `.execute(db)
}
