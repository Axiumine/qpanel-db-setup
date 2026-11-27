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
export async function assertMigratorRole<DB>(db: Kysely<DB>): Promise<string> {
  const role = await currentRole(db)
  if (!role.endsWith('_migrator')) {
    throw new Error(`Refusing to run as "${role}": the migrations run only as a qpanel_<env>_migrator role.`)
  }
  return role
}

/**
 * Refuses to go on unless the connection is an app role (`qpanel_<env>_app`): the role the services use, with data
 * access and no DDL. The master-key commands change rows and never the schema, so the role that owns every table
 * would be more than they need, and a superuser or a migrator in `DATABASE_URL` is a mistake worth stopping on.
 * Returns the role name, which is not a secret.
 */
export async function assertAppRole<DB>(db: Kysely<DB>): Promise<string> {
  const role = await currentRole(db)
  if (!role.endsWith('_app')) {
    throw new Error(`Refusing to run as "${role}": the master-key commands run only as a qpanel_<env>_app role.`)
  }
  return role
}

async function currentRole<DB>(db: Kysely<DB>): Promise<string> {
  const { rows } = await sql<{ role: string }>`SELECT current_user AS role`.execute(db)
  // `SELECT current_user` always answers with exactly one row.
  const [{ role }] = rows as [{ role: string }]
  return role
}
