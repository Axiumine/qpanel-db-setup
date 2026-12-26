import pg from 'pg'

/**
 * One test database for every Stryker worker. The integration tests reset the database they run against, so two workers on
 * one database drop each other's tables, and Stryker records each such failure as a killed mutant.
 *
 * With `QPANEL_TEST_WORKERS` above 1 the databases `<base>_w1` to `<base>_w<workers + SPARE_DATABASES>` must exist, copies
 * of the bootstrapped test database (gates.yml makes them). A test file takes one that nobody holds, by a PostgreSQL advisory
 * lock in the base database, and gives it back when it ends. A worker that is killed loses its connection, and the server
 * frees the lock. Not `STRYKER_MUTATOR_WORKER`: Stryker counts that id up at every worker it replaces.
 *
 * ⚠️ This file imports nothing from `src/`: that code is mutated, and a mutant must not decide which database a test gets.
 */

const URL_VARIABLES = ['DATABASE_MIGRATOR_URL_TEST', 'DATABASE_URL_TEST'] as const
/** A worker that Stryker replaces may not have let go of its database when the next one starts. */
const SPARE_DATABASES = 2
const SLOT_LOCK = 727_001
const BUILD_LOCK = 727_002
const RETRY_MS = 100

const WORKER_SUFFIX = /_w\d+$/

function exported(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not exported: the workers' databases need it.`)
  return value
}

function withDatabase(url: string, suffix: string): string {
  const parsed = new URL(url)
  parsed.pathname = parsed.pathname.replace(WORKER_SUFFIX, '') + suffix
  return parsed.toString()
}

/** A connection to the base database, where the locks live: advisory locks are per database. */
async function openBase(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: withDatabase(exported('DATABASE_URL_TEST'), '') })
  await client.connect()
  return client
}

async function tryLock(client: pg.Client, lock: number, key: number): Promise<boolean> {
  const { rows } = await client.query<{ got: boolean }>('SELECT pg_try_advisory_lock($1, $2) AS got', [lock, key])
  return rows[0]?.got === true
}

/** Polls rather than waits in the server: the app role's `statement_timeout` would cancel a long wait. */
async function waitFor<Value>(attempt: () => Promise<Value | undefined>, limitMs: number, message: string): Promise<Value> {
  const deadline = Date.now() + limitMs
  for (;;) {
    const value = await attempt()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

/** Points the two test URLs at a database nobody else holds. Returns the function that gives it back. */
export async function claimDatabase(): Promise<() => Promise<void>> {
  const workers = Number(process.env.QPANEL_TEST_WORKERS ?? 1)
  if (!(workers > 1)) return () => Promise.resolve()

  const client = await openBase()
  try {
    const slot = await waitFor(
      async () => {
        for (let n = 1; n <= workers + SPARE_DATABASES; n += 1) if (await tryLock(client, SLOT_LOCK, n)) return n
        return undefined
      },
      20_000,
      'Timed out waiting for a test database: every one of them is held.'
    )
    for (const name of URL_VARIABLES) process.env[name] = withDatabase(exported(name), `_w${String(slot)}`)
  } catch (error) {
    await client.end()
    throw error
  }
  return () => client.end()
}

/**
 * Runs `task` while no other test process runs one. For the package build: every Stryker worker shares one sandbox, and
 * `yarn build` removes `dist/` before it writes it.
 */
export async function withBuildLock<Value>(task: () => Promise<Value>): Promise<Value> {
  const client = await openBase()
  try {
    await waitFor(
      async () => ((await tryLock(client, BUILD_LOCK, 0)) ? true : undefined),
      90_000,
      'Timed out waiting for the package build lock.'
    )
    return await task()
  } finally {
    await client.end()
  }
}
