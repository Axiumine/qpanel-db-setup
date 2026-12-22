import type { InfisicalFetch } from '@axiumine/qpanel-common/config/infisical'
import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import type { Database } from '@axiumine/qpanel-common/db/schema'
import { readMasterKeyRing } from '@axiumine/qpanel-common/encryption/masterKeyRing'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSessionVerifier, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import type { Kysely } from 'kysely'

import { resetAdminPassword } from './admin.mts'
import { type AdminInvocation, type Invocation, type MasterKeyInvocation, parseInvocation, USAGE } from './arguments.mts'
import { createMigration } from './create.mts'
import { assertAppRole, assertMigratorRole, openDatabase } from './database.mts'
import { requireVariable } from './env.mts'
import {
  INFISICAL_NAMES,
  INFISICAL_SECRET_PATHS,
  INFISICAL_TEST_SECRET_PATHS,
  loadFromInfisical,
  type Wanted
} from './infisical.mts'
import { runKeygrip } from './keygrip.mts'
import { addVersion, mint, retire, rewrap, status } from './masterKey.mts'
import { createMigrator, MIGRATIONS_DIR, type Output, runCommand } from './migrator.mts'
import { hashPassword } from './password.mts'
import { type OpenAdminRedis, type OpenRedis, openRedisCluster, redisConfigFromEnv } from './redis.mts'
import { countSecretsByKeyVersion } from './secrets.mts'
import { resolveAppTarget, resolveTarget } from './target.mts'

export interface CliContext {
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  err: (line: string) => void
  migrationsDir?: string
  /** How the `keygrip` commands reach Redis. The cluster client of `redis` unless a test hands in another. */
  openRedis?: OpenRedis
  /** How `admin reset-password` reaches Redis. The same cluster client unless a test hands in another. */
  openAdminRedis?: OpenAdminRedis
  /** Where `admin reset-password` takes the new password from: the first line of standard input (bin.mts). Nothing else is a source. */
  readPassword?: () => Promise<string>
  /** bcrypt at 14 rounds unless a test hands in a cheaper hash. */
  hashPassword?: (password: string) => Promise<string>
  /** How Infisical is reached. Node's `fetch` unless a test hands in another. */
  fetch?: InfisicalFetch
}

/** What an error says, with the children of an AggregateError (a refused connection on every address) spelled out. */
export function messageOf(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(messageOf).join('; ')
  return error instanceof Error ? error.message : String(error)
}

/**
 * `scheme://user:password@`: the password is what follows the first colon of the user info, up to the last `@` of the authority
 * (the user name has no colon, and a password may hold an `@`, a colon or a space).
 */
const WRITTEN_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/?#:]*:([^/?#]*)@/i

/**
 * The password exactly as it was typed, which `new URL` does not give back: it escapes a space to `%20` and drops a tab,
 * and a driver that is handed `a %41` quotes it as typed in a message.
 */
function writtenPassword(url: string): string {
  return WRITTEN_PASSWORD.exec(url)?.[1] ?? ''
}

/** Every string that would give the connection away: the whole URL, and its password as typed, as parsed and decoded. */
export function secretsOf(url: string): string[] {
  const secrets = [url, writtenPassword(url)]
  try {
    const { password } = new URL(url)
    secrets.push(password)
    secrets.push(decodeURIComponent(password))
  } catch {
    // Not a URL, or a malformed escape: the whole string and the password as typed are all there is to hide.
  }
  return [...new Set(secrets)].filter((secret) => secret !== '')
}

/** The message with every secret blanked, whatever library put it there. */
export function redact(message: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.replaceAll(secret, '***'), message)
}

/**
 * Runs `run` against the app role's connection (`DATABASE_URL`, or `DATABASE_URL_TEST` for the test database): the role
 * the services use, data access and no DDL. The URL and its password go to `secrets` before anything can fail with them in
 * the message, the role is checked and named, and the pool is closed whatever happens.
 */
async function withAppDatabase<T>(
  test: boolean,
  env: NodeJS.ProcessEnv,
  io: Output,
  secrets: string[],
  run: (db: Kysely<Database>) => Promise<T>
): Promise<T> {
  const target = resolveAppTarget(test, env)
  secrets.push(...secretsOf(target.url))
  const db = createDatabase({ connectionString: target.url, max: 2 })
  try {
    io.out(`Target: ${target.label} database, as ${await assertAppRole(db)}`)
    return await run(db)
  } finally {
    await db.destroy()
  }
}

async function runMasterKey(
  invocation: MasterKeyInvocation,
  env: NodeJS.ProcessEnv,
  io: Output,
  secrets: string[]
): Promise<void> {
  if (invocation.action === 'mint') return mint(invocation.path, io)
  if (invocation.action === 'add-version') return addVersion(invocation.path, io)
  if (invocation.action === 'status' || invocation.action === 'rewrap') {
    const { test, path } = invocation
    const run = invocation.action === 'status' ? status : rewrap
    // A ring that cannot be read stops the run before it connects to anything.
    const ring = readMasterKeyRing(path)
    return withAppDatabase(test, env, io, secrets, (db) => run(db, ring, io))
  }
  const { test, path, version } = invocation
  const countOnVersion = (on: number): Promise<number> =>
    withAppDatabase(test, env, io, secrets, async (db) => (await countSecretsByKeyVersion(db)).get(on) ?? 0)
  return retire(path, version, countOnVersion, io)
}

/**
 * `admin reset-password` (Phase 21). Redis is opened **before** the database is touched: a Redis that cannot be reached must stop the
 * run while nothing has changed, since a reset that cannot end the sessions is half of one. The Redis password and the KEK go to
 * `secrets` the moment they are read, the database is the app role's (what the services use: the command changes rows and never the
 * schema), and both connections are closed whatever happens.
 */
async function runAdmin(invocation: AdminInvocation, context: CliContext, secrets: string[]): Promise<void> {
  const { env, out, openAdminRedis = openRedisCluster, readPassword, hashPassword: hash = hashPassword } = context
  // It ends sessions (`revokeAllSessions` deletes) and writes none, so it reads with the public key: it holds no signing key.
  const keys = createKeyspace(
    requireVariable(env, 'REDIS_KEY'),
    createSessionVerifier(requireVariable(env, 'SESSION_VERIFY_KEY'))
  )
  const config = redisConfigFromEnv(env)
  secrets.push(config.password)
  // A database that is not named stops the run before it prints or opens anything: Redis is not opened for nothing.
  resolveAppTarget(invocation.test, env)
  const deps = {
    readPassword: readPassword ?? (() => Promise.reject(new Error('This command reads the new password from standard input.'))),
    hashPassword: hash
  }

  out(`Target: Redis namespace ${keys.prefix}`)
  const redis = await openAdminRedis(config)
  try {
    await withAppDatabase(invocation.test, env, { out }, secrets, (db) =>
      resetAdminPassword(db, redis, keys, invocation.addresses, deps, { out }, secrets)
    )
  } finally {
    await redis.close()
  }
}

async function runMigration(
  command: 'up' | 'down' | 'status',
  test: boolean,
  env: NodeJS.ProcessEnv,
  io: Output,
  migrationsDir: string,
  secrets: string[]
): Promise<void> {
  const target = resolveTarget(test, env)
  secrets.push(...secretsOf(target.url))
  const db = openDatabase(target.url)
  try {
    io.out(`Target: ${target.label} database, as ${await assertMigratorRole(db)}`)
    await runCommand(command, createMigrator(db, migrationsDir), io)
  } finally {
    await db.destroy()
  }
}

/**
 * What a command asks of Infisical, `undefined` for nothing. A new migration file and a key file made or extended read no
 * variable it may hold. A run against the test database asks only when its `*_TEST` URL has no value, and for that URL
 * alone (parent ADR-041). The others run with Infisical unreachable.
 */
function wantedFrom(invocation: Invocation, env: NodeJS.ProcessEnv): Wanted | undefined {
  if (invocation.command === 'create' || invocation.command === 'session-key') return undefined
  // `mint` and `add-version` only write the key file: they are the `master-key` actions with no database to choose.
  if (invocation.command === 'master-key' && !('test' in invocation)) return undefined
  if (!('test' in invocation && invocation.test)) return { names: INFISICAL_NAMES, secretPaths: INFISICAL_SECRET_PATHS }
  const name =
    invocation.command === 'master-key' || invocation.command === 'admin' ? 'DATABASE_URL_TEST' : 'DATABASE_MIGRATOR_URL_TEST'
  return env[name] ? undefined : { names: [name], secretPaths: INFISICAL_TEST_SECRET_PATHS }
}

async function execute(invocation: Invocation, context: CliContext, secrets: string[]): Promise<void> {
  const { env, out, migrationsDir = MIGRATIONS_DIR, openRedis = openRedisCluster, fetch = globalThis.fetch } = context
  const wanted = wantedFrom(invocation, env)
  if (wanted !== undefined) await loadFromInfisical(env, fetch, out, wanted)
  if (invocation.command === 'create') {
    out(`Created ${await createMigration(migrationsDir, invocation.name, new Date())}`)
  } else if (invocation.command === 'master-key') {
    await runMasterKey(invocation, env, { out }, secrets)
  } else if (invocation.command === 'keygrip') {
    await runKeygrip(invocation, env, { out }, openRedis, secrets)
  } else if (invocation.command === 'admin') {
    await runAdmin(invocation, context, secrets)
  } else if (invocation.command === 'session-key') {
    // The public key of the signing key: a plain line, for `SESSION_VERIFY_KEY`. The signing key itself is never printed.
    const signingKey = requireVariable(env, 'SESSION_SIGNING_KEY')
    secrets.push(signingKey)
    out(sessionVerifyKeyOf(signingKey))
  } else {
    await runMigration(invocation.command, invocation.test, env, { out }, migrationsDir, secrets)
  }
}

/**
 * The command line: returns the exit code, 0 done, 1 failed, 2 not understood. Output goes through `out` and `err`
 * and never includes a connection URL, a password, a key or a token. Two things keep that true. A command that fails
 * after it has read a secret has the secret blanked out of whatever a library said. A command line that is not
 * understood fails before anything is read, so there is nothing to blank: its refusal names a word's position and
 * never quotes a word, because a stray argument may be a connection URL typed in the wrong place.
 */
export async function main(argv: readonly string[], context: CliContext): Promise<number> {
  let invocation: Invocation
  try {
    invocation = parseInvocation(argv)
  } catch (error) {
    context.err(messageOf(error))
    context.err(USAGE)
    return 2
  }

  // A command registers its secrets as it reads them. One that fails before it has read any (a variable that is
  // not set) has nothing to blank, and its message names the variable and never its value.
  const secrets: string[] = []
  try {
    await execute(invocation, context, secrets)
    return 0
  } catch (error) {
    context.err(redact(messageOf(error), secrets))
    return 1
  }
}
