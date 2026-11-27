import { type Kysely, sql } from 'kysely'

// Billing (ADR-019). EUR is the only currency, so `domain.currency` goes. Every priced item carries a price, payment
// terms in days and an invoice frequency, and the price is the amount of EACH invoice: EUR 10 invoiced monthly is 10 a
// month, a domain is typically EUR 15 invoiced annually. A domain's price stays required (its column is renamed, the
// data kept); a service's price is optional, and its three billing columns are all null or all set, because a price
// without a frequency, or a frequency without a price, says nothing a report could use.
//
// The enum is created here and used here, so nothing needs `ALTER TYPE ... ADD VALUE`, which cannot run in the
// transaction the migrator wraps every pending migration in. Existing domain rows become annual, 30 days.
//
// `down` restores the previous shape. `currency` comes back as the last column of `domain` (PostgreSQL appends a
// column); nothing reads a column by position.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.invoice_frequency AS ENUM ('monthly', 'quarterly', 'semiannual', 'annual', 'one_off');

    ALTER TABLE qpanel.domain DROP COLUMN currency;
    ALTER TABLE qpanel.domain RENAME COLUMN annual_fee_cents TO price_cents;
    ALTER TABLE qpanel.domain RENAME CONSTRAINT domain_annual_fee_cents_not_negative TO domain_price_cents_not_negative;
    ALTER TABLE qpanel.domain
      ADD COLUMN invoice_frequency qpanel.invoice_frequency NOT NULL DEFAULT 'annual',
      ADD COLUMN payment_terms_days integer NOT NULL DEFAULT 30,
      ADD CONSTRAINT domain_payment_terms_days_range CHECK (payment_terms_days BETWEEN 0 AND 365);

    ALTER TABLE qpanel.service
      ADD COLUMN price_cents integer,
      ADD COLUMN invoice_frequency qpanel.invoice_frequency,
      ADD COLUMN payment_terms_days integer,
      ADD CONSTRAINT service_price_cents_not_negative CHECK (price_cents >= 0),
      ADD CONSTRAINT service_payment_terms_days_range CHECK (payment_terms_days BETWEEN 0 AND 365),
      ADD CONSTRAINT service_billing_all_or_none CHECK (num_nulls(price_cents, invoice_frequency, payment_terms_days) IN (0, 3));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.service
      DROP COLUMN price_cents,
      DROP COLUMN invoice_frequency,
      DROP COLUMN payment_terms_days;

    ALTER TABLE qpanel.domain
      DROP COLUMN invoice_frequency,
      DROP COLUMN payment_terms_days;
    ALTER TABLE qpanel.domain RENAME CONSTRAINT domain_price_cents_not_negative TO domain_annual_fee_cents_not_negative;
    ALTER TABLE qpanel.domain RENAME COLUMN price_cents TO annual_fee_cents;
    ALTER TABLE qpanel.domain
      ADD COLUMN currency char(3) NOT NULL DEFAULT 'EUR',
      ADD CONSTRAINT domain_currency_format CHECK (currency ~ '^[A-Z]{3}$');

    DROP TYPE qpanel.invoice_frequency;
  `.execute(db)
}
