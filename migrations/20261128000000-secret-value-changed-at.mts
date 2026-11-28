import { type Kysely, sql } from 'kysely'

// `secret.value_changed_at`: when the VALUE of a secret last changed. `updated_at` cannot say it: the trigger
// `secret_set_updated_at` bumps it on every update, and `master-key rewrap` updates every row, so a re-wrap would
// reset the age of every secret and "secrets older than 12 months" would count none. Only a service that creates or
// replaces a password writes this column; the re-wrap never does (it writes `wrapped_dek`, `key_version`, `rotated_at`).
//
// The default is `now()`, so a service that inserts a secret names nothing. Existing rows are dated by `updated_at`,
// the latest moment their value can have changed (no re-wrap has run anywhere yet). The backfill is an UPDATE, and the
// trigger would turn `updated_at` into `now()` on every row, destroying the date it copies from: it is switched off for
// that one statement and on again right after, inside the migration's transaction. The app role keeps its table-wide
// grants, which cover a column added later.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.secret ADD COLUMN value_changed_at timestamptz NOT NULL DEFAULT now();

    ALTER TABLE qpanel.secret DISABLE TRIGGER secret_set_updated_at;
    UPDATE qpanel.secret SET value_changed_at = updated_at;
    ALTER TABLE qpanel.secret ENABLE TRIGGER secret_set_updated_at;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.secret DROP COLUMN value_changed_at;
  `.execute(db)
}
