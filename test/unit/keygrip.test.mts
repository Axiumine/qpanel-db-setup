import { randomBytes } from 'node:crypto'

import { type KeygripRecord, readKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { describe, expect, it } from 'vitest'

import type { KeygripInvocation } from '../../src/arguments.mts'
import { runKeygrip } from '../../src/keygrip.mts'
import { openRedisCluster, type RedisConfig, redisConfigFromEnv } from '../../src/redis.mts'
import { FakeRedis } from '../support/fakeRedis.mts'

const PREFIX = 'qpanel_dev:test:unit-run:'
const PASSWORD = 'redis-password-that-must-stay-secret'

function setup(overrides: Record<string, string | undefined> = {}) {
  const kek = randomBytes(32)
  const env: NodeJS.ProcessEnv = {
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'db1.test',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'db2.test',
    REDIS_DB2_PORT: '6380',
    REDIS_DB3_HOST: 'db3.test',
    REDIS_DB3_PORT: '6381',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: PASSWORD,
    REDIS_KEY: PREFIX,
    KEYGRIP_KEK: kek.toString('base64'),
    ...overrides
  }
  const redis = new FakeRedis()
  const opened: RedisConfig[] = []
  const out: string[] = []
  const secrets: string[] = []
  const run = (invocation: KeygripInvocation, withEnv: NodeJS.ProcessEnv = env) =>
    runKeygrip(
      invocation,
      withEnv,
      {
        out: (line) => {
          out.push(line)
        }
      },
      (config) => {
        opened.push(config)
        return Promise.resolve(redis)
      },
      secrets
    )
  const read = (withKek: Buffer = kek): Promise<KeygripRecord> => readKeygrip(redis, createKeyspace(PREFIX), withKek)
  return { env, kek, redis, opened, out, secrets, run, read }
}

const seed: KeygripInvocation = { command: 'keygrip', action: 'seed' }
const rotate: KeygripInvocation = { command: 'keygrip', action: 'rotate' }
const retire = (id: string): KeygripInvocation => ({ command: 'keygrip', action: 'retire', id })
const status: KeygripInvocation = { command: 'keygrip', action: 'status' }
const undo: KeygripInvocation = { command: 'keygrip', action: 'undo' }
const rewrap: KeygripInvocation = { command: 'keygrip', action: 'rewrap' }
const RELOAD = 'A service that watches the key set reloads it by itself: see "keygrip status", and restart one that does not.'

describe('redisConfigFromEnv', () => {
  const env: NodeJS.ProcessEnv = {
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'db1.test',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'db2.test',
    REDIS_DB2_PORT: '6380',
    REDIS_DB3_HOST: 'db3.test',
    REDIS_DB3_PORT: '6381',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: PASSWORD
  }

  it('describes the three root nodes and the user, from the variables koa-utils reads', () => {
    expect(redisConfigFromEnv(env)).toEqual({
      rootNodes: ['redis://db1.test:6379', 'redis://db2.test:6380', 'redis://db3.test:6381'],
      username: 'qpanel_dev',
      password: PASSWORD
    })
  })

  it.each([undefined, '', '0', 'true', '2'])('refuses REDIS_IS_CLUSTER=%j: qPanel talks to a cluster only', (value) => {
    const message = 'REDIS_IS_CLUSTER is not 1: qPanel talks to a Redis cluster only.'

    expect(() => redisConfigFromEnv({ ...env, REDIS_IS_CLUSTER: value })).toThrow(new Error(message))
  })

  it.each([
    'REDIS_DB1_HOST',
    'REDIS_DB1_PORT',
    'REDIS_DB2_HOST',
    'REDIS_DB2_PORT',
    'REDIS_DB3_HOST',
    'REDIS_DB3_PORT',
    'REDIS_USERNAME',
    'REDIS_PASSWORD'
  ])('names %s when it is missing or empty, and quotes no value', (name) => {
    const message = `${name} is not set. Put it in this repo's env file (template: env.example) or export it, then run again.`

    expect(() => redisConfigFromEnv({ ...env, [name]: undefined })).toThrow(new Error(message))
    expect(() => redisConfigFromEnv({ ...env, [name]: '' })).toThrow(new Error(message))
  })
})

describe('openRedisCluster', () => {
  it('rejects at once when no root node answers, and the message has neither the user nor the password', async () => {
    const config: RedisConfig = {
      rootNodes: ['redis://127.0.0.1:1', 'redis://127.0.0.1:2', 'redis://127.0.0.1:3'],
      username: 'qpanel_dev',
      password: PASSWORD
    }

    const error: unknown = await openRedisCluster(config).then(
      () => undefined,
      (caught: unknown) => caught
    )

    expect(error).toBeInstanceOf(Error)
    // A closed port is refused on a workstation and answered "no route" by the egress guard of the hardened runner (ADR-051).
    expect((error as Error).message).toMatch(/ECONNREFUSED|EHOSTUNREACH/)
    expect((error as Error).message).not.toContain(PASSWORD)
  })
})

describe('keygrip seed', () => {
  it('writes version 1 with one key, k1, wrapped under the KEK, and reports the version and the fingerprint', async () => {
    const { run, read, out, redis, opened, env } = setup()

    await run(seed)

    const record = await read()
    expect(record.version).toBe(1)
    expect(record.keys.map((key) => key.id)).toEqual(['k1'])
    expect(out).toEqual([`Target: Redis namespace ${PREFIX}`, `Seeded the key set: version 1, fingerprint ${record.fp}.`])
    expect(opened).toEqual([
      {
        rootNodes: ['redis://db1.test:6379', 'redis://db2.test:6380', 'redis://db3.test:6381'],
        username: 'qpanel_dev',
        password: env.REDIS_PASSWORD
      }
    ])
    expect([...redis.hashes.keys()]).toEqual([`${PREFIX}keygrip`])
    expect(redis.closed).toBe(1)
  })

  it('prints no key material, and no secret it was given', async () => {
    const { run, read, out, kek } = setup()

    await run(seed)

    const [key] = (await read()).keys
    const text = out.join('\n')
    expect(text).not.toContain(key?.material ?? '')
    expect(text).not.toContain(PASSWORD)
    expect(text).not.toContain(kek.toString('base64'))
  })

  it('registers the KEK and the Redis password as secrets to blank out of any message', async () => {
    const { run, secrets, kek } = setup()

    await run(seed)

    expect(secrets).toEqual([kek.toString('base64'), PASSWORD])
  })

  it('refuses when a record exists, writes nothing and still lets go of Redis', async () => {
    const { run, redis } = setup()
    await run(seed)
    const before = structuredClone(Object.fromEntries(redis.hashes))

    await expect(run(seed)).rejects.toMatchObject({ name: 'KeygripError', code: 'KEYGRIP_RECORD_EXISTS' })

    expect(Object.fromEntries(redis.hashes)).toEqual(before)
    expect(redis.closed).toBe(2)
  })
})

describe('keygrip rotate', () => {
  it('mints a new signer, goes to version 2, and says that the services reload it', async () => {
    const { run, read, out } = setup()
    await run(seed)
    out.length = 0

    await run(rotate)

    const record = await read()
    expect(record.version).toBe(2)
    expect(record.keys.map((key) => key.id)).toEqual(['k2', 'k1'])
    expect(out).toEqual([
      `Target: Redis namespace ${PREFIX}`,
      `Rotated the key set: version 2, fingerprint ${record.fp}.`,
      RELOAD
    ])
  })

  it('refuses when nothing was seeded, and still lets go of Redis', async () => {
    const { run, redis } = setup()

    await expect(run(rotate)).rejects.toMatchObject({ name: 'KeygripError', code: 'KEYGRIP_RECORD_MISSING' })

    expect(redis.hashes.size).toBe(0)
    expect(redis.closed).toBe(1)
  })

  it('refuses a KEK that is not the one the record was wrapped under, and leaves the record as it is', async () => {
    const { run, redis, env } = setup()
    await run(seed)
    const before = structuredClone(Object.fromEntries(redis.hashes))

    await expect(run(rotate, { ...env, KEYGRIP_KEK: randomBytes(32).toString('base64') })).rejects.toMatchObject({
      code: 'KEYGRIP_KEK_MISMATCH'
    })

    expect(Object.fromEntries(redis.hashes)).toEqual(before)
  })
})

describe('keygrip retire', () => {
  it('drops the named key, goes to the next version, and says that the services reload it', async () => {
    const { run, read, out } = setup()
    await run(seed)
    await run(rotate)
    out.length = 0

    await run(retire('k1'))

    const record = await read()
    expect(record.version).toBe(3)
    expect(record.keys.map((key) => key.id)).toEqual(['k2'])
    expect(out).toEqual([`Target: Redis namespace ${PREFIX}`, `Retired key k1: version 3, fingerprint ${record.fp}.`, RELOAD])
  })

  it('refuses the key that signs, and a key that is not there, and changes nothing', async () => {
    const { run, redis } = setup()
    await run(seed)
    await run(rotate)
    const before = structuredClone(Object.fromEntries(redis.hashes))

    await expect(run(retire('k2'))).rejects.toMatchObject({ code: 'KEYGRIP_RETIRE_CURRENT' })
    await expect(run(retire('k9'))).rejects.toMatchObject({ code: 'KEYGRIP_RETIRE_UNKNOWN' })

    expect(Object.fromEntries(redis.hashes)).toEqual(before)
    expect(redis.closed).toBe(4)
  })
})

describe('keygrip, before it connects', () => {
  it('names REDIS_KEY when it is missing, before it has read any secret', async () => {
    const { run, secrets, opened } = setup({ REDIS_KEY: undefined })

    await expect(run(seed)).rejects.toThrow(
      new Error("REDIS_KEY is not set. Put it in this repo's env file (template: env.example) or export it, then run again.")
    )

    expect(secrets).toEqual([])
    expect(opened).toEqual([])
  })

  it.each(['qpanel_prod:staging:', 'qpanel_dev', 'other:', 'qpanel_test:'])(
    'refuses REDIS_KEY %j with a message that does not quote it',
    async (key) => {
      const { run, opened } = setup({ REDIS_KEY: key })

      await expect(run(seed)).rejects.toMatchObject({
        name: 'SessionInputError',
        message: 'REDIS_KEY must be qpanel_<dev|staging|prod>: with its trailing colon, and only test: segments after it'
      })

      expect(opened).toEqual([])
    }
  )

  it('names KEYGRIP_KEK when it is missing, before it has read any secret', async () => {
    const { run, secrets, opened } = setup({ KEYGRIP_KEK: undefined })

    await expect(run(seed)).rejects.toThrow(
      new Error("KEYGRIP_KEK is not set. Put it in this repo's env file (template: env.example) or export it, then run again.")
    )

    expect(secrets).toEqual([])
    expect(opened).toEqual([])
  })

  it('refuses a KEK that is not 32 bytes of base64, registers it as a secret, and does not quote it', async () => {
    const { run, secrets, opened } = setup({ KEYGRIP_KEK: 'c2hvcnQ=' })

    await expect(run(seed)).rejects.toMatchObject({ code: 'KEYGRIP_KEK_MISMATCH' })

    expect(secrets).toEqual(['c2hvcnQ='])
    expect(opened).toEqual([])
  })

  it('refuses a Redis that is not described, after registering the KEK but before connecting', async () => {
    const { run, kek, secrets, opened } = setup({ REDIS_USERNAME: undefined })

    await expect(run(seed)).rejects.toThrow(
      new Error(
        "REDIS_USERNAME is not set. Put it in this repo's env file (template: env.example) or export it, then run again."
      )
    )

    expect(secrets).toEqual([kek.toString('base64')])
    expect(opened).toEqual([])
  })

  it('has nothing to let go of when the connection fails', async () => {
    const { env } = setup()
    const out: string[] = []

    await expect(
      runKeygrip(
        seed,
        env,
        {
          out: (line) => {
            out.push(line)
          }
        },
        () => Promise.reject(new Error('connect ECONNREFUSED')),
        []
      )
    ).rejects.toThrow('connect ECONNREFUSED')

    expect(out).toEqual([`Target: Redis namespace ${PREFIX}`])
  })
})

describe('keygrip undo', () => {
  it('brings the previous signer back as the next version, keeps the newer key verifying, and says so', async () => {
    const { run, read, out } = setup()
    await run(seed)
    await run(rotate)
    const rotated = await read()
    out.length = 0

    await run(undo)

    const record = await read()
    expect(record.version).toBe(3)
    expect(record.keys.map((key) => key.id)).toEqual(['k1', 'k2'])
    expect(record.keys.map((key) => key.material)).toEqual([rotated.keys[1]?.material, rotated.keys[0]?.material])
    expect(out).toEqual([
      `Target: Redis namespace ${PREFIX}`,
      `Brought the previous signing key back: version 3, fingerprint ${record.fp}.`,
      'Key k2 signs no more and still verifies: no session ends. Retire it once it must not.',
      RELOAD
    ])
  })

  it('refuses a set of one key and a namespace never seeded, and changes nothing', async () => {
    const { run, redis } = setup()
    await expect(run(undo)).rejects.toMatchObject({ code: 'KEYGRIP_RECORD_MISSING' })
    await run(seed)
    const before = structuredClone(Object.fromEntries(redis.hashes))

    await expect(run(undo)).rejects.toMatchObject({ code: 'KEYGRIP_NOTHING_TO_UNDO' })

    expect(Object.fromEntries(redis.hashes)).toEqual(before)
  })

  it('refuses while another command holds the next version, and writes nothing', async () => {
    const { run, redis } = setup()
    await run(seed)
    await run(rotate)
    redis.strings.set(createKeyspace(PREFIX).keygripClaim(3), '1')
    const before = structuredClone(Object.fromEntries(redis.hashes))

    await expect(run(undo)).rejects.toMatchObject({ code: 'KEYGRIP_CONFLICT' })

    expect(Object.fromEntries(redis.hashes)).toEqual(before)
  })
})

describe('keygrip rewrap', () => {
  const newKek = randomBytes(32)
  const withNew = { KEYGRIP_KEK_NEW: newKek.toString('base64') }

  it('wraps the same keys under the new KEK as the next version, and the old one opens it no more', async () => {
    const { run, read, out, env } = setup()
    await run(seed)
    await run(rotate)
    const before = await read()
    out.length = 0

    await run(rewrap, { ...env, ...withNew })

    const record = await read(newKek)
    expect(record).toEqual({ ...before, version: before.version + 1 })
    await expect(read()).rejects.toMatchObject({ code: 'KEYGRIP_KEK_MISMATCH' })
    expect(out).toEqual([
      `Target: Redis namespace ${PREFIX}`,
      `Wrapped the key set under the new KEK: version 3, fingerprint ${record.fp}.`,
      'Now give every service the new value as KEYGRIP_KEK and restart it: a running one keeps its keys, and none starts with the old KEK.'
    ])
  })

  it('registers both KEKs as secrets and prints neither, nor key material', async () => {
    const { run, read, out, secrets, env, kek } = setup()
    await run(seed)
    secrets.length = 0

    await run(rewrap, { ...env, ...withNew })

    expect(secrets).toEqual([kek.toString('base64'), newKek.toString('base64'), PASSWORD])
    const text = out.join('\n')
    for (const value of [kek.toString('base64'), newKek.toString('base64'), PASSWORD]) expect(text).not.toContain(value)
    for (const key of (await read(newKek)).keys) expect(text).not.toContain(key.material)
  })

  it.each([
    [
      'missing',
      undefined,
      "KEYGRIP_KEK_NEW is not set. Put it in this repo's env file (template: env.example) or export it, then run again."
    ],
    ['not 32 bytes of base64', 'c2hvcnQ=', 'KEYGRIP_KEK_NEW is not base64 of 32 bytes.']
  ])('refuses a new KEK that is %s before it connects, and does not quote it', async (_label, value, message) => {
    const { run, env, opened } = setup()

    await expect(run(rewrap, { ...env, KEYGRIP_KEK_NEW: value })).rejects.toThrow(new Error(message))

    expect(opened).toEqual([])
  })

  it('refuses the KEK the record is already under before it connects', async () => {
    const { run, env, opened } = setup()

    await expect(run(rewrap, { ...env, KEYGRIP_KEK_NEW: env.KEYGRIP_KEK })).rejects.toThrow(
      new Error('KEYGRIP_KEK_NEW is the same key as KEYGRIP_KEK: there is nothing to wrap again.')
    )

    expect(opened).toEqual([])
  })
})

describe('keygrip status', () => {
  const holder = (service: string, instance: string, version: number, expiresAt = '2999-01-01T00:00:00.000Z') =>
    JSON.stringify({ service, instance, version, seenAt: '2026-12-21T00:00:00.000Z', expiresAt })
  const holders = createKeyspace(PREFIX).keygripHolders()

  it('shows the version, the fingerprint and the number of keys, and changes nothing', async () => {
    const { run, read, out, redis } = setup()
    await run(seed)
    await run(rotate)
    const record = await read()
    const before = structuredClone(Object.fromEntries(redis.hashes))
    out.length = 0

    await run(status)

    expect(out).toEqual([
      `Target: Redis namespace ${PREFIX}`,
      `Key set: version 2, fingerprint ${record.fp}, 2 key(s).`,
      'Holders: none has reported a version lately.'
    ])
    expect(Object.fromEntries(redis.hashes)).toEqual(before)
  })

  it('lists the watching services with the version each holds, the expired ones left out, and never a key', async () => {
    const { run, read, out, redis, kek } = setup()
    await run(seed)
    await run(rotate)
    await redis.hSet(holders, {
      b: holder('refresh', 'b1', 1),
      a: holder('logout', 'a1', 2),
      c: holder('public', 'c1', 2),
      gone: holder('public', 'dead', 2, '2000-01-01T00:00:00.000Z')
    })
    out.length = 0

    await run(status)

    expect(out.slice(2)).toEqual([
      'Holders: 2 of 3 on version 2.',
      '  logout (instance a1): version 2, seen 2026-12-21T00:00:00.000Z',
      '  public (instance c1): version 2, seen 2026-12-21T00:00:00.000Z',
      '  refresh (instance b1): version 1, seen 2026-12-21T00:00:00.000Z'
    ])
    const text = out.join('\n')
    expect(text).not.toContain(kek.toString('base64'))
    for (const key of (await read()).keys) expect(text).not.toContain(key.material)
  })

  it('refuses a KEK the record is not under, and a namespace never seeded', async () => {
    const { run, env } = setup()
    await expect(run(status)).rejects.toMatchObject({ code: 'KEYGRIP_RECORD_MISSING' })
    await run(seed)

    await expect(run(status, { ...env, KEYGRIP_KEK: randomBytes(32).toString('base64') })).rejects.toMatchObject({
      code: 'KEYGRIP_KEK_MISMATCH'
    })
  })
})
