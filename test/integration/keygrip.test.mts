import { randomBytes } from 'node:crypto'

import { readKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { main } from '../../src/cli.mts'
import { openRedisTestRun, redisTestEnv, type RedisTestRun } from '../support/redis.mts'

// The Keygrip commands against the owner's Redis cluster as `qpanel_dev`, under `qpanel_dev:test:<run id>:<n>:` (the real
// cluster client, the real record, the real wrapping). Every test has a namespace of its own, and the run deletes only the
// keys it touched: the ACL of `qpanel_dev` has no SCAN, so nothing is ever swept.

const RELOAD = 'A service that watches the key set reloads it by itself: see "keygrip status", and restart one that does not.'

let run: RedisTestRun

beforeAll(async () => {
  run = await openRedisTestRun()
})

afterAll(async () => {
  await run.close()
})

/** One test's world: its namespace, its KEK, and the command line against them. */
function world() {
  const prefix = run.fresh()
  const kek = randomBytes(32)
  const env: NodeJS.ProcessEnv = { ...redisTestEnv(), REDIS_KEY: prefix, KEYGRIP_KEK: kek.toString('base64') }
  const keys = createKeyspace(prefix)

  async function cli(...argv: string[]) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(['keygrip', ...argv], {
      env,
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      }
    })
    // The record has no TTL by design, so a test that dies here would leave it for good: bound it, whatever the outcome.
    await run.cluster.expire(keys.keygrip(), 3600)
    return { code, out, err }
  }

  return { prefix, kek, env, keys, cli, read: () => readKeygrip(run.cluster, keys, kek) }
}

describe('keygrip against the cluster', () => {
  it('seeds the record, wrapped under the KEK, with no TTL, and reports the version and the fingerprint', async () => {
    const { prefix, keys, cli, read } = world()

    const key = keys.keygrip()
    const seeded = await cli('seed')
    const record = await read()

    expect(seeded).toEqual({
      code: 0,
      out: [`Target: Redis namespace ${prefix}`, `Seeded the key set: version 1, fingerprint ${record.fp}.`],
      err: []
    })
    expect(record.version).toBe(1)
    expect(record.keys.map((entry) => entry.id)).toEqual(['k1'])
    expect(Object.keys(await run.cluster.hGetAll(key)).sort()).toEqual(['fp', 'issued', 'version', 'wrapped'])
    expect(JSON.stringify(seeded)).not.toContain(record.keys[0]?.material ?? '')
  })

  it('writes the record with no TTL: it is the one key a service cannot do without', async () => {
    const { keys, env } = world()
    const key = keys.keygrip()
    const out: string[] = []

    // Not through `cli()`, which bounds the key at once: this test is about the key as the command leaves it.
    const code = await main(['keygrip', 'seed'], {
      env,
      out: (line) => {
        out.push(line)
      },
      err: () => undefined
    })
    const ttl = await run.cluster.ttl(key)
    await run.cluster.expire(key, 3600)

    expect(code).toBe(0)
    expect(out).toHaveLength(2)
    expect(ttl).toBe(-1)
  })

  it('refuses to seed twice, and the first record is still there, whole', async () => {
    const { cli, read } = world()
    await cli('seed')
    const first = await read()

    const second = await cli('seed')

    expect(second).toEqual({
      code: 1,
      out: [expect.stringMatching(/^Target: Redis namespace qpanel_dev:test:/) as string],
      err: ['A Keygrip key set already exists: rotate it instead of seeding it again.']
    })
    expect(await read()).toEqual(first)
  })

  it('rotates: a new signer in front, the old one behind it, the next version', async () => {
    const { cli, read } = world()
    await cli('seed')
    const before = await read()

    const rotated = await cli('rotate')

    const record = await read()
    expect(rotated.code).toBe(0)
    expect(rotated.out.slice(1)).toEqual([`Rotated the key set: version 2, fingerprint ${record.fp}.`, RELOAD])
    expect(record.version).toBe(2)
    expect(record.keys.map((entry) => entry.id)).toEqual(['k2', 'k1'])
    expect(record.keys[1]).toEqual(before.keys[0])
  })

  it('retires a key that does not sign, and refuses the one that does and one that is not there', async () => {
    const { cli, read } = world()
    await cli('seed')
    await cli('rotate')

    const current = await cli('retire', 'k2')
    const unknown = await cli('retire', 'k9')
    const retired = await cli('retire', 'k1')

    const record = await read()
    expect(current.err).toEqual(['The key that signs cannot be retired on its own: rotate first, then retire it.'])
    expect(unknown.err).toEqual(['No key in the current set has that id: nothing was retired.'])
    expect(retired.out.slice(1)).toEqual([`Retired key k1: version 3, fingerprint ${record.fp}.`, RELOAD])
    expect([current.code, unknown.code, retired.code]).toEqual([1, 1, 0])
    expect(record.version).toBe(3)
    expect(record.keys.map((entry) => entry.id)).toEqual(['k2'])
  })

  it('refuses to rotate when nothing was seeded in that namespace', async () => {
    const { cli } = world()

    const { code, err } = await cli('rotate')

    expect({ code, err }).toEqual({
      code: 1,
      err: [
        'No Keygrip key set in Redis: REDIS_KEY names a namespace this environment was never seeded into, or the seed has not run.'
      ]
    })
  })

  it('refuses a KEK that is not the one the record was wrapped under, prints neither, and changes nothing', async () => {
    const { env, keys, cli, read } = world()
    await cli('seed')
    const before = await read()
    const other = randomBytes(32).toString('base64')
    const out: string[] = []
    const err: string[] = []

    const code = await main(['keygrip', 'rotate'], {
      env: { ...env, KEYGRIP_KEK: other },
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      }
    })
    await run.cluster.expire(keys.keygrip(), 3600)

    expect(code).toBe(1)
    expect(err).toEqual(['KEYGRIP_KEK is not base64 of 32 bytes, or is not the key the Keygrip record was wrapped under.'])
    expect([...out, ...err].join('\n')).not.toContain(other)
    expect(await read()).toEqual(before)
  })

  it('undoes a rotation: the previous key signs again and the newer one still verifies', async () => {
    const { cli, read } = world()
    await cli('seed')
    await cli('rotate')
    const rotated = await read()

    const undone = await cli('undo')

    const record = await read()
    expect(undone.code).toBe(0)
    expect(record.version).toBe(3)
    expect(record.keys.map((entry) => entry.id)).toEqual(['k1', 'k2'])
    expect(record.keys.map((entry) => entry.material)).toEqual([rotated.keys[1]?.material, rotated.keys[0]?.material])
  })

  it('wraps the key set under a new KEK, which alone opens it, and leaves no claim behind', async () => {
    const { env, kek, keys, cli, read } = world()
    await cli('seed')
    const before = await read()
    const newKek = randomBytes(32)
    env.KEYGRIP_KEK_NEW = newKek.toString('base64')

    const { code, out } = await cli('rewrap')

    expect(code).toBe(0)
    expect(out.join('\n')).not.toContain(env.KEYGRIP_KEK_NEW)
    expect(await readKeygrip(run.cluster, keys, newKek)).toEqual({ ...before, version: 2 })
    await expect(readKeygrip(run.cluster, keys, kek)).rejects.toMatchObject({ code: 'KEYGRIP_KEK_MISMATCH' })
    expect(await run.cluster.exists(keys.keygripClaim(2))).toBe(0)
  })

  it('shows the version, the fingerprint and the holders that watch the record', async () => {
    const { keys, cli, read } = world()
    await cli('seed')
    const record = await read()
    await run.cluster.hSet(keys.keygripHolders(), {
      a: JSON.stringify({
        service: 'logout',
        instance: 'a1',
        version: 1,
        seenAt: '2026-12-21T00:00:00.000Z',
        expiresAt: '2999-01-01T00:00:00.000Z'
      })
    })
    await run.cluster.expire(keys.keygripHolders(), 3600)

    const { code, out } = await cli('status')

    expect(code).toBe(0)
    expect(out.slice(1)).toEqual([
      `Key set: version 1, fingerprint ${record.fp}, 1 key(s).`,
      'Holders: 1 of 1 on version 1.',
      '  logout (instance a1): version 1, seen 2026-12-21T00:00:00.000Z'
    ])
  })

  it('keeps one namespace apart from another', async () => {
    const one = world()
    const two = world()

    await one.cli('seed')

    expect(Object.keys(await run.cluster.hGetAll(two.keys.keygrip()))).toEqual([])
    expect((await two.cli('rotate')).code).toBe(1)
  })

  it('exits 1 and does not print the password when the user is not allowed in', async () => {
    const { env } = world()
    const wrong = 'not-the-password-of-anyone'
    const out: string[] = []
    const err: string[] = []

    const code = await main(['keygrip', 'seed'], {
      env: { ...env, REDIS_PASSWORD: wrong },
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      }
    })

    expect(code).toBe(1)
    expect(err).toHaveLength(1)
    expect([...out, ...err].join('\n')).not.toContain(wrong)
  })
})
