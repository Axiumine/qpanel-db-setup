import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'

/**
 * Opens the migrator's connection. Two connections at most: the migrator role is limited to five, and the
 * integration tests hold connections of their own beside the runner's.
 */
export function openDatabase(url: string): Kysely<unknown> {
  return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 2 }) }) })
}

/**
 * Refuses to go on unless the connection is a migrator role (`qpanel_<env>_migrator`). The migrations
 * create and own every object and derive the app role from the name of the role that runs them, and the
 * app role owns nothing: running them as anything else would fail half-way or, worse, succeed on the wrong
 * database. Returns the role name, which is not a secret.
 */
export async function assertMigratorRole(db: Kysely<unknown>): Promise<string> {
  const { role } = await db.selectNoFrom(sql<string>`current_user`.as('role')).executeTakeFirstOrThrow()
  if (!role.endsWith('_migrator')) {
    throw new Error(`Refusing to run as "${role}": the migrations run only as a qpanel_<env>_migrator role.`)
  }
  return role
}
