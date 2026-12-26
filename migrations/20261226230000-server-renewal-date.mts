import { type Kysely, sql } from 'kysely'

// The day a server renews, optional. `renewal_months` counts from it: only the day given is kept, and which renewal comes next is
// worked out when it is read, so a monthly renewal of a 31st stays on the 31st in the months that have one.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE qpanel.server ADD COLUMN renewal_date date;`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE qpanel.server DROP COLUMN renewal_date;`.execute(db)
}
