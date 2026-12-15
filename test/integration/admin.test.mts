import { randomBytes } from 'node:crypto'

import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import { hashSessionToken } from '@axiumine/qpanel-common/session/digest'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { networkIdentity, pairIdentity, RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { createSessionVerifier, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import { compare } from '@node-rs/bcrypt'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { AFTER_COMMIT_FAILURE, resetAdminPassword } from '../../src/admin.mts'
import { main } from '../../src/cli.mts'
import type { AdminRedisConnection } from '../../src/redis.mts'
import { emptyTables, openMigratorDatabase, rebuild } from '../support/db.mts'
import { requireEnv } from '../support/env.mts'
import { FakeAdminRedis } from '../support/fakeAdminRedis.mts'
import { openRedisTestRun, redisTestEnv, type RedisTestRun } from '../support/redis.mts'

// `admin reset-password` against qpanel_test as `qpanel_test_app` (the role it uses, and the role the services use), with a
// Redis that is a map in memory where the order and the failures are the point, and once against the owner's cluster as
// `qpanel_dev`. The passwords are made up here and never a real one.

const EMAIL = 'owner@example.test'
const OLD_HASH = '$2b$14$old-hash-that-no-password-matches'
const NEW_PASSWORD = 'a-new-password-that-is-long-enough-1'
const PREFIX = 'qpanel_dev:test:admin-unit:'
const SIGNING_KEY = randomBytes(32).toString('base64')
const keys = createKeyspace(PREFIX, createSessionVerifier(sessionVerifyKeyOf(SIGNING_KEY)))
/** A hash as cheap as the tests need and as recognisable as they want: the real one is proved on its own, below. */
const fakeHash = (password: string): Promise<string> => Promise.resolve(`$test$${Buffer.from(password).toString('base64')}`)

let migrator: Kysely<unknown>
let typed: Kysely<Database>
let run: RedisTestRun

beforeAll(async () => {
  migrator = openMigratorDatabase()
  await rebuild(migrator)
  typed = createDatabase({ connectionString: requireEnv('DATABASE_URL_TEST'), max: 2 })
  run = await openRedisTestRun()
})

beforeEach(async () => {
  await emptyTables(migrator)
})

afterAll(async () => {
  await run.close()
  await typed.destroy()
  await migrator.destroy()
})

async function seedAdmin(): Promise<void> {
  await sql`
    INSERT INTO qpanel.admin (email, password_hash, password_changed_at, updated_at)
    VALUES (${EMAIL}, ${OLD_HASH}, now() - interval '2 days', now() - interval '2 days')
  `.execute(migrator)
}

interface AdminRow {
  email: string
  password_hash: string
  changed_ago_seconds: number
  updated_ago_seconds: number
}

async function adminRow(): Promise<AdminRow | undefined> {
  return (
    await sql<AdminRow>`
      SELECT email::text AS email, password_hash,
        extract(epoch FROM now() - password_changed_at)::float8 AS changed_ago_seconds,
        extract(epoch FROM now() - updated_at)::float8 AS updated_ago_seconds
      FROM qpanel.admin
    `.execute(migrator)
  ).rows[0]
}

async function auditRows() {
  return (
    await sql<{
      action: string
      entity_type: string | null
      entity_id: string | null
      ip: string | null
      user_agent: string | null
      detail: unknown
    }>`
      SELECT action, entity_type, entity_id, ip, user_agent, detail FROM qpanel.audit_event WHERE action = 'admin_password_reset' ORDER BY id
    `.execute(migrator)
  ).rows
}

/** A login as the services leave it: the refresh half, the access half it names, and the index field of the refresh half. */
function seedSession(redis: FakeAdminRedis, name: string) {
  const refreshKey = keys.session(`refresh:${name}`)
  const accessKey = keys.session(`access:${name}`)

  redis.hashes.set(
    refreshKey,
    new Map([
      ['adminId', ADMIN_ID],
      ['accessKey', accessKey]
    ])
  )
  redis.hashes.set(accessKey, new Map([['adminId', ADMIN_ID]]))
  const index = redis.hashes.get(keys.sessionIndex(ADMIN_ID)) ?? new Map<string, string>()
  index.set(hashSessionToken(`refresh:${name}`), '1')
  redis.hashes.set(keys.sessionIndex(ADMIN_ID), index)

  return { refreshKey, accessKey }
}

function seedCounter(redis: FakeAdminRedis, policy: { bucket: string }, identity: string): string {
  const key = keys.rateLimit(policy.bucket, identity)
  redis.counters.set(key, '9')
  return key
}

interface Reset {
  out: string[]
  secrets: string[]
  readCount: number
  hashed: string[]
}

async function reset(redis: AdminRedisConnection, password: string, addresses: readonly string[] = []): Promise<Reset> {
  const state: Reset = { out: [], secrets: [], readCount: 0, hashed: [] }

  await resetAdminPassword(
    typed,
    redis,
    keys,
    addresses,
    {
      readPassword: () => {
        state.readCount += 1
        return Promise.resolve(password)
      },
      hashPassword: (given) => {
        state.hashed.push(given)
        return fakeHash(given)
      }
    },
    {
      out: (line) => {
        state.out.push(line)
      }
    },
    state.secrets
  )

  return state
}

describe('resetAdminPassword', () => {
  it('writes the hash of the new password and moves the time of the change, and touches nothing else of the row', async () => {
    await seedAdmin()

    await reset(new FakeAdminRedis(), NEW_PASSWORD)

    const row = await adminRow()
    expect(row?.password_hash).toBe(await fakeHash(NEW_PASSWORD))
    expect(row?.email).toBe(EMAIL)
    expect(row?.changed_ago_seconds).toBeLessThan(60)
    expect(row?.updated_ago_seconds).toBeLessThan(60)
  })

  it('writes one audit row: the action, the admin, no address, no user agent, and nothing in the detail', async () => {
    await seedAdmin()

    await reset(new FakeAdminRedis(), NEW_PASSWORD)

    expect(await auditRows()).toEqual([
      { action: 'admin_password_reset', entity_type: 'admin', entity_id: '1', ip: null, user_agent: null, detail: {} }
    ])
  })

  it('ends every session, the access half and the refresh half, empties the index, and counts them', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    const first = seedSession(redis, 'one')
    const second = seedSession(redis, 'two')

    const { out } = await reset(redis, NEW_PASSWORD)

    for (const key of [first.refreshKey, first.accessKey, second.refreshKey, second.accessKey, keys.sessionIndex(ADMIN_ID)]) {
      expect(redis.hashes.has(key)).toBe(false)
    }
    expect(out).toContain('Ended 2 session(s).')
  })

  it('says it ended none when no session is open', async () => {
    await seedAdmin()

    const { out } = await reset(new FakeAdminRedis(), NEW_PASSWORD)

    expect(out).toEqual([
      'The password of the admin is reset.',
      'Ended 0 session(s).',
      "Cleared the login counters of the admin's email and of 0 address(es)."
    ])
  })

  it('clears the counters of the email, and of each address given, in their network and in their pair with the email', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    const cleared = [
      seedCounter(redis, RATE_LIMITS.loginGlobal, EMAIL),
      seedCounter(redis, RATE_LIMITS.loginEmail, EMAIL),
      seedCounter(redis, RATE_LIMITS.loginIp, '192.0.2.7'),
      seedCounter(redis, RATE_LIMITS.loginFailure, pairIdentity(EMAIL, '192.0.2.7')),
      // An IPv6 client is counted by its /64: any address of the network clears it.
      seedCounter(redis, RATE_LIMITS.loginIp, networkIdentity('2001:db8:1:2::5')),
      seedCounter(redis, RATE_LIMITS.loginFailure, pairIdentity(EMAIL, networkIdentity('2001:db8:1:2::5')))
    ]
    const kept = [
      seedCounter(redis, RATE_LIMITS.loginIp, '192.0.2.8'),
      seedCounter(redis, RATE_LIMITS.loginFailure, pairIdentity('someone@example.test', '192.0.2.7')),
      seedCounter(redis, RATE_LIMITS.loginFailure, pairIdentity(EMAIL, '192.0.2.8')),
      seedCounter(redis, RATE_LIMITS.loginGlobal, 'someone@example.test'),
      seedCounter(redis, RATE_LIMITS.refreshToken, EMAIL),
      seedCounter(redis, RATE_LIMITS.loginIp, networkIdentity('2001:db8:1:3::5'))
    ]

    const { out } = await reset(redis, NEW_PASSWORD, ['192.0.2.7', '2001:db8:1:2:aaaa:bbbb:cccc:dddd'])

    for (const key of cleared) expect(redis.counters.has(key)).toBe(false)
    for (const key of kept) expect(redis.counters.has(key)).toBe(true)
    expect(out.at(-1)).toBe("Cleared the login counters of the admin's email and of 2 address(es).")
  })

  it('commits the new password before it ends a session: by the first Redis command the row holds it', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    seedSession(redis, 'one')
    let hashAtFirstCommand: string | undefined
    redis.beforeFirstCommand = async () => {
      hashAtFirstCommand = (await adminRow())?.password_hash
    }

    await reset(redis, NEW_PASSWORD)

    expect(hashAtFirstCommand).toBe(await fakeHash(NEW_PASSWORD))
  })

  it('issues one command per key, never a delete of two keys, which a cluster refuses', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    seedSession(redis, 'one')

    await reset(redis, NEW_PASSWORD, ['192.0.2.7'])

    expect(redis.commands.length).toBeGreaterThan(0)
    for (const command of redis.commands) expect(command.split(' ')).toHaveLength(2)
  })

  it('reads the policy of the web app: a password the policy refuses changes nothing and says the policy sentence', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    seedSession(redis, 'one')

    const failure = await reset(redis, 'short').catch((error: unknown) => error)

    expect(failure).toEqual(new Error('The password must be at least 12 characters long.'))
    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
    expect(await auditRows()).toEqual([])
    expect(redis.commands).toEqual([])
  })

  it('holds the password to the email of the admin row: it must not contain the name part of it', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()

    await expect(reset(redis, 'The-Owner-Of-This-1')).rejects.toThrow(
      new Error('The password must not contain the name part of your email address.')
    )

    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
    expect(redis.commands).toEqual([])
  })

  it('hands the password to the secrets the moment it is read, before the policy can refuse it', async () => {
    await seedAdmin()
    const state: Reset = { out: [], secrets: [], readCount: 0, hashed: [] }

    await resetAdminPassword(
      typed,
      new FakeAdminRedis(),
      keys,
      [],
      { readPassword: () => Promise.resolve('short'), hashPassword: fakeHash },
      { out: () => undefined },
      state.secrets
    ).catch(() => undefined)

    expect(state.secrets).toEqual(['short'])
  })

  it('hashes nothing, reads no password and touches no Redis key when there is no admin', async () => {
    const redis = new FakeAdminRedis()
    const state: Reset = { out: [], secrets: [], readCount: 0, hashed: [] }
    const failure = await resetAdminPassword(
      typed,
      redis,
      keys,
      ['192.0.2.7'],
      {
        readPassword: () => {
          state.readCount += 1
          return Promise.resolve(NEW_PASSWORD)
        },
        hashPassword: fakeHash
      },
      { out: (line) => state.out.push(line) },
      state.secrets
    ).catch((error: unknown) => error)

    expect(failure).toEqual(new Error('There is no admin account yet: open the web app and set it up first.'))
    expect({ reads: state.readCount, out: state.out, secrets: state.secrets, commands: redis.commands }).toEqual({
      reads: 0,
      out: [],
      secrets: [],
      commands: []
    })
    expect(await auditRows()).toEqual([])
  })

  it('writes the hash and the audit row together: when the audit row is refused the password stays the old one, and no session ends', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    const session = seedSession(redis, 'one')
    const counter = seedCounter(redis, RATE_LIMITS.loginGlobal, EMAIL)
    const refusing = typed.withPlugin({
      transformQuery: ({ node }) => {
        if (node.kind === 'InsertQueryNode') throw new Error('the audit row is refused')
        return node
      },
      transformResult: (args) => Promise.resolve(args.result)
    })

    await expect(
      resetAdminPassword(
        refusing,
        redis,
        keys,
        [],
        { readPassword: () => Promise.resolve(NEW_PASSWORD), hashPassword: fakeHash },
        { out: () => undefined },
        []
      )
    ).rejects.toThrow('the audit row is refused')

    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
    expect(redis.hashes.has(session.refreshKey)).toBe(true)
    expect(redis.counters.has(counter)).toBe(true)
    expect(redis.commands).toEqual([])
  })

  it.each(['hKeys', 'hGet', 'hDel', 'del'])(
    'says the password is reset and what is left to do when Redis fails on %s, and quotes nothing of the failure',
    async (command) => {
      await seedAdmin()
      const redis = new FakeAdminRedis()
      seedSession(redis, 'one')
      seedCounter(redis, RATE_LIMITS.loginGlobal, EMAIL)
      redis.failing.add(command)
      const state: Reset = { out: [], secrets: [], readCount: 0, hashed: [] }

      const failure = await resetAdminPassword(
        typed,
        redis,
        keys,
        ['192.0.2.7'],
        { readPassword: () => Promise.resolve(NEW_PASSWORD), hashPassword: fakeHash },
        { out: (line) => state.out.push(line) },
        state.secrets
      ).catch((error: unknown) => error)

      expect(failure).toEqual(new Error(AFTER_COMMIT_FAILURE))
      expect((failure as Error).message).toBe(
        'The password is reset, but ending the sessions or clearing the login counters failed: run the command again, with the same password.'
      )
      expect((failure as Error).message).not.toContain('xx-redis-password-that-must-stay-secret')
      expect((await adminRow())?.password_hash).toBe(await fakeHash(NEW_PASSWORD))
      expect(state.out).toEqual(['The password of the admin is reset.'])
    }
  )

  it('is run again to the end after a failure: the second run ends what the first left and clears what it left', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    const session = seedSession(redis, 'one')
    const counter = seedCounter(redis, RATE_LIMITS.loginGlobal, EMAIL)
    redis.failing.add('hKeys')
    await reset(redis, NEW_PASSWORD).catch(() => undefined)
    redis.failing.clear()

    await reset(redis, NEW_PASSWORD)

    expect(redis.hashes.has(session.refreshKey)).toBe(false)
    expect(redis.counters.has(counter)).toBe(false)
    expect((await auditRows()).length).toBe(2)
  })

  it('never prints the password, in what it says or in what it writes to the audit row', async () => {
    await seedAdmin()

    const { out } = await reset(new FakeAdminRedis(), NEW_PASSWORD, ['192.0.2.7'])

    expect(out.join('\n')).not.toContain(NEW_PASSWORD)
    expect(JSON.stringify(await auditRows())).not.toContain(NEW_PASSWORD)
  })
})

describe('admin reset-password through the command line', () => {
  const baseEnv = (): NodeJS.ProcessEnv => ({
    DATABASE_URL_TEST: requireEnv('DATABASE_URL_TEST'),
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'db1.test',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'db2.test',
    REDIS_DB2_PORT: '6379',
    REDIS_DB3_HOST: 'db3.test',
    REDIS_DB3_PORT: '6379',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'xx-redis-password-that-must-stay-secret',
    REDIS_KEY: PREFIX,
    SESSION_VERIFY_KEY: sessionVerifyKeyOf(SIGNING_KEY)
  })

  async function cli(
    argv: string[],
    options: {
      env?: NodeJS.ProcessEnv
      redis?: FakeAdminRedis | 'refuse' | 'default'
      password?: string // the word 'none' means no password is piped in
      real?: boolean
    } = {}
  ) {
    const out: string[] = []
    const err: string[] = []
    const opened: unknown[] = []
    const { env = baseEnv(), redis = new FakeAdminRedis(), password = NEW_PASSWORD, real = false } = options
    const code = await main(argv, {
      env,
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      },
      ...(redis === 'default'
        ? {}
        : {
            openAdminRedis: (config) => {
              opened.push(config)
              if (redis === 'refuse') return Promise.reject(new Error(`connect ECONNREFUSED as ${config.password}`))
              return Promise.resolve(redis)
            }
          }),
      ...(password === 'none' ? {} : { readPassword: () => Promise.resolve(password) }),
      ...(real ? {} : { hashPassword: fakeHash })
    })
    return { code, out, err, opened }
  }

  it('resets the password and says what it did, on the test database, as the app role, without the password or the Redis password', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()
    seedSession(redis, 'one')

    const { code, out, err } = await cli(['admin', 'reset-password', '--test', '--address', '192.0.2.7'], { redis })

    expect({ code, err }).toEqual({ code: 0, err: [] })
    expect(out).toEqual([
      `Target: Redis namespace ${PREFIX}`,
      'Target: test database, as qpanel_test_app',
      'The password of the admin is reset.',
      'Ended 1 session(s).',
      "Cleared the login counters of the admin's email and of 1 address(es)."
    ])
    expect((await adminRow())?.password_hash).toBe(await fakeHash(NEW_PASSWORD))
    expect(redis.closed).toBe(1)
  })

  it('hashes with bcrypt at 14 rounds by default, and what it stores is a hash the new password verifies against', async () => {
    await seedAdmin()

    const { code } = await cli(['admin', 'reset-password', '--test'], { real: true })

    const stored = (await adminRow())?.password_hash ?? ''
    expect(code).toBe(0)
    expect(stored).toMatch(/^\$2[abxy]\$14\$/)
    expect(await compare(NEW_PASSWORD, stored)).toBe(true)
  })

  it('opens Redis first: when it cannot be reached nothing has changed, the Redis password is not printed, and no connection is left', async () => {
    await seedAdmin()

    const { code, out, err, opened } = await cli(['admin', 'reset-password', '--test'], { redis: 'refuse' })

    expect({ code, out: out.length, opened: opened.length }).toEqual({ code: 1, out: 1, opened: 1 })
    expect(out[0]).toBe(`Target: Redis namespace ${PREFIX}`)
    expect(err.join('\n')).toContain('ECONNREFUSED')
    expect(err.join('\n')).not.toContain('xx-redis-password-that-must-stay-secret')
    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
    expect(await auditRows()).toEqual([])
  })

  it('lets go of Redis when the reset fails, and exits 1 with what the policy says and not the password', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()

    const { code, err } = await cli(['admin', 'reset-password', '--test'], { redis, password: 'short' })

    expect(code).toBe(1)
    expect(err).toHaveLength(1)
    expect(err.join('\n')).not.toContain('short')
    expect(redis.closed).toBe(1)
    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
  })

  it('redacts the password from a failure that quotes it, as it does the Redis password', async () => {
    await seedAdmin()
    const out: string[] = []
    const err: string[] = []

    const code = await main(['admin', 'reset-password', '--test'], {
      env: baseEnv(),
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      },
      openAdminRedis: () => Promise.resolve(new FakeAdminRedis()),
      readPassword: () => Promise.resolve(NEW_PASSWORD),
      hashPassword: (given) => Promise.reject(new Error(`hash of ${given} failed`))
    })

    expect(code).toBe(1)
    expect(err).toEqual(['hash of *** failed'])
    expect(out.join('\n')).not.toContain(NEW_PASSWORD)
    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
  })

  it('refuses to run with nowhere to read the password from, and changes nothing', async () => {
    await seedAdmin()
    const redis = new FakeAdminRedis()

    const { code, err } = await cli(['admin', 'reset-password', '--test'], { redis, password: 'none' })

    expect(code).toBe(1)
    expect(err).toEqual(['This command reads the new password from standard input.'])
    expect(redis.closed).toBe(1)
    expect((await adminRow())?.password_hash).toBe(OLD_HASH)
  })

  it.each(['SESSION_VERIFY_KEY', 'REDIS_KEY', 'REDIS_PASSWORD', 'DATABASE_URL_TEST'])(
    'names %s and does nothing when it is missing',
    async (name) => {
      await seedAdmin()
      const env = { ...baseEnv(), [name]: undefined }
      const redis = new FakeAdminRedis()

      const { code, out, err, opened } = await cli(['admin', 'reset-password', '--test'], { env, redis })

      expect({ code, opened: opened.length }).toEqual({ code: 1, opened: 0 })
      expect(out).toEqual([])
      expect(err.join('\n')).toContain(name)
      expect((await adminRow())?.password_hash).toBe(OLD_HASH)
    }
  )

  it('refuses a SESSION_VERIFY_KEY that is no key, without quoting it', async () => {
    await seedAdmin()

    const { code, err } = await cli(['admin', 'reset-password', '--test'], {
      env: { ...baseEnv(), SESSION_VERIFY_KEY: 'not-a-key-hunter2' }
    })

    expect(code).toBe(1)
    expect(err.join('\n')).not.toContain('hunter2')
  })

  it('refuses a reset when there is no admin, and says so', async () => {
    const { code, err } = await cli(['admin', 'reset-password', '--test'])

    expect(code).toBe(1)
    expect(err).toEqual(['There is no admin account yet: open the web app and set it up first.'])
  })
})

describe('admin reset-password against the cluster', () => {
  it('ends the sessions and clears the counters it names on the real cluster, one command per key, and leaves the others', async () => {
    await seedAdmin()
    const prefix = run.fresh()
    const realKeys = createKeyspace(prefix, createSessionVerifier(sessionVerifyKeyOf(SIGNING_KEY)))
    const refreshKey = realKeys.session('refresh:live')
    const accessKey = realKeys.session('access:live')
    const counter = realKeys.rateLimit(RATE_LIMITS.loginGlobal.bucket, EMAIL)
    const other = realKeys.rateLimit(RATE_LIMITS.loginGlobal.bucket, 'someone@example.test')
    await run.cluster.hSet(refreshKey, { adminId: ADMIN_ID, accessKey })
    await run.cluster.hSet(accessKey, { adminId: ADMIN_ID })
    await run.cluster.hSet(realKeys.sessionIndex(ADMIN_ID), { [hashSessionToken('refresh:live')]: '1' })
    await run.cluster.set(counter, '9')
    await run.cluster.set(other, '9')
    const out: string[] = []
    const err: string[] = []

    // No `openAdminRedis`: the default is the cluster client, which opens the nodes this environment names.
    const code = await main(['admin', 'reset-password', '--test'], {
      env: {
        ...redisTestEnv(),
        DATABASE_URL_TEST: requireEnv('DATABASE_URL_TEST'),
        REDIS_KEY: prefix,
        SESSION_VERIFY_KEY: sessionVerifyKeyOf(SIGNING_KEY)
      },
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      },
      readPassword: () => Promise.resolve(NEW_PASSWORD),
      hashPassword: fakeHash
    })

    expect({ code, err }).toEqual({ code: 0, err: [] })
    expect(out).toContain('Ended 1 session(s).')
    expect(await run.cluster.exists(refreshKey)).toBe(0)
    expect(await run.cluster.exists(accessKey)).toBe(0)
    expect(await run.cluster.exists(realKeys.sessionIndex(ADMIN_ID))).toBe(0)
    expect(await run.cluster.exists(counter)).toBe(0)
    expect(await run.cluster.exists(other)).toBe(1)
  })
})
