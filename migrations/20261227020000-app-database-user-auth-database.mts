import { type Kysely, sql } from 'kysely'

// The database a MongoDB application database user authenticates against (`authSource`), as `db_account.auth_database` is for a
// management account. Nullable: unset, the connection outputs take the instance's `authSource`, then the application database.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.app_database_user ADD COLUMN auth_database text;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE qpanel.app_database_user DROP COLUMN auth_database;
  `.execute(db)
}
