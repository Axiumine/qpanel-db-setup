import { randomBytes } from 'node:crypto'

import { createCluster } from 'redis'

import { loadTestEnv, requireEnv } from './env.mts'

/**
 * The only Redis user the integration tests may connect as, and the only part of its keyspace they may touch. The ACL of
 * `qpanel_dev` already refuses every other key; these two constants are the second lock, so a wrong variable cannot point a
 * test run at another user or another prefix (CLAUDE.md of the workspace: integration tests add `test:`). The same approach
 * as `qpanel-common`'s `test/support/redis.mts`.
 */
const TEST_USER = 'qpanel_dev'
const TEST_PREFIX_ROOT = `${TEST_USER}:test:`

/** The variables the Keygrip commands read to reach the cluster, as the tests got them (never printed). */
export const REDIS_VARIABLES = [
  'REDIS_IS_CLUSTER',
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD'
] as const

export type TestCluster = ReturnType<typeof createTestCluster>

/** The Redis variables of this environment, after checking that the user is the test user and no other. */
export function redisTestEnv(): Record<(typeof REDIS_VARIABLES)[number], string> {
  loadTestEnv()
  const env = Object.fromEntries(REDIS_VARIABLES.map((name) => [name, requireEnv(name)])) as Record<
    (typeof REDIS_VARIABLES)[number],
    string
  >
  if (env.REDIS_USERNAME !== TEST_USER) {
    throw new Error(`REDIS_USERNAME is not ${TEST_USER}: the integration tests connect as that user and as no other.`)
  }
  return env
}

function createTestCluster() {
  const env = redisTestEnv()

  return createCluster({
    rootNodes: [
      { url: `redis://${env.REDIS_DB1_HOST}:${env.REDIS_DB1_PORT}` },
      { url: `redis://${env.REDIS_DB2_HOST}:${env.REDIS_DB2_PORT}` },
      { url: `redis://${env.REDIS_DB3_HOST}:${env.REDIS_DB3_PORT}` }
    ],
    defaults: { username: env.REDIS_USERNAME, password: env.REDIS_PASSWORD }
  })
}

export interface RedisTestRun {
  /**
   * The cluster client, wrapped so that every key a command is issued against is remembered. The ACL of `qpanel_dev` has no
   * `SCAN` (and no `KEYS`), so a sweep by prefix is not available: the run deletes exactly the keys it saw.
   */
  cluster: TestCluster
  /** `qpanel_dev:test:<run id>:`, unique to this call. No other run, mutant or file ever reads or writes under it. */
  prefix: string
  /** A fresh sub-prefix of `prefix` per test, so one test never sees another's keys. */
  fresh(): string
  /** Every key under `prefix` this run has issued a command against, in no particular order. */
  touched(): string[]
  /** Deletes every key this run touched and closes the connection. */
  close(): Promise<void>
}

/**
 * Opens the cluster as `qpanel_dev` and gives this test file a prefix of its own. Every call mints a new run id and nothing
 * under it is ever shared, so a killed Stryker worker leaves only garbage that nobody reads.
 */
export async function openRedisTestRun(): Promise<RedisTestRun> {
  const cluster = createTestCluster()
  await cluster.connect()

  const prefix = `${TEST_PREFIX_ROOT}${Date.now().toString(36)}-${randomBytes(4).toString('hex')}:`
  const touched = new Set<string>()
  let counter = 0

  const tracked = new Proxy(cluster, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property)

      if (typeof member !== 'function') return member

      return (...args: unknown[]) => {
        const [first] = args
        if (typeof first === 'string' && first.startsWith(prefix)) touched.add(first)

        return (member as (...a: unknown[]) => unknown).apply(target, args)
      }
    }
  })

  return {
    cluster: tracked,
    prefix,
    fresh: () => `${prefix}t${String((counter += 1))}:`,
    touched: () => [...touched],
    close: async () => {
      await Promise.all([...touched].map((key) => cluster.del(key)))
      await cluster.close()
    }
  }
}
