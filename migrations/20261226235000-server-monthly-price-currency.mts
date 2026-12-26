import { type Kysely, sql } from 'kysely'

// The currency of a server's monthly price, euro unless said otherwise: a hosting provider does not always bill in euro.
// `monthly_price_cents` is in hundredths of this currency, so only currencies with two decimals are listed. Every other amount
// of the panel stays euro (ADR-019).
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TYPE qpanel.currency AS ENUM ('eur', 'usd', 'gbp', 'chf');

    ALTER TABLE qpanel.server ADD COLUMN monthly_price_currency qpanel.currency NOT NULL DEFAULT 'eur';
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.server DROP COLUMN monthly_price_currency;
    DROP TYPE qpanel.currency;
  `.execute(db)
}
