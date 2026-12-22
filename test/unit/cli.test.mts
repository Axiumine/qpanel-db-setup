import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readMasterKeyRing, serializeMasterKeyRing } from '@axiumine/qpanel-common/encryption/masterKeyRing'
import { readKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { createSessionSigner, createSessionVerifier, sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { USAGE } from '../../src/arguments.mts'
import { main, messageOf, redact, secretsOf } from '../../src/cli.mts'
import { TEMPLATE } from '../../src/create.mts'
import type { OpenRedis } from '../../src/redis.mts'
import { FakeRedis } from '../support/fakeRedis.mts'

function run(argv: string[], env: NodeJS.ProcessEnv = {}, migrationsDir?: string, openRedis?: OpenRedis) {
  const out: string[] = []
  const err: string[] = []
  const done = main(argv, {
    env,
    out: (line) => {
      out.push(line)
    },
    err: (line) => {
      err.push(line)
    },
    ...(migrationsDir === undefined ? {} : { migrationsDir }),
    ...(openRedis === undefined ? {} : { openRedis })
  })
  return done.then((code) => ({ code, out, err }))
}

describe('messageOf', () => {
  it('is the message of an Error', () => {
    expect(messageOf(new Error('boom'))).toBe('boom')
  })

  it('spells out the children of an AggregateError, which has no message of its own', () => {
    const error = new AggregateError([
      new Error('connect ECONNREFUSED ::1:5432'),
      new Error('connect ECONNREFUSED 127.0.0.1:5432')
    ])

    expect(messageOf(error)).toBe('connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432')
  })

  it('is the text of anything that is not an Error', () => {
    expect(messageOf('plain')).toBe('plain')
    expect(messageOf(42)).toBe('42')
  })
})

describe('secretsOf and redact', () => {
  it('collects the whole URL and its password as written and decoded', () => {
    expect(secretsOf('postgresql://role:p%40ss@host:5432/db')).toEqual([
      'postgresql://role:p%40ss@host:5432/db',
      'p%40ss',
      'p@ss'
    ])
  })

  it('collects the password as typed when the URL parser rewrites it', () => {
    const url = 'postgresql://u:a %41@host/x'

    expect(secretsOf(url)).toEqual([url, 'a %41', 'a%20%41', 'a A'])
    expect(redact('password a %41 refused', secretsOf(url))).toBe('password *** refused')
  })

  it('collects a password that holds an @ or a colon, as typed', () => {
    const url = 'postgres://u:p@ss:w0rd@host/x'

    expect(secretsOf(url)).toContain('p@ss:w0rd')
  })

  it('reads the password as typed after a user name of any length, and not the user name', () => {
    const url = 'postgresql://qpanel_app:a %41@host/x'

    expect(secretsOf(url)).toContain('a %41')
    expect(secretsOf(url)).not.toContain('qpanel_app')
    expect(redact('password a %41 refused', secretsOf(url))).toBe('password *** refused')
  })

  it('collects the password of an empty user name, and only from a text that starts with the scheme', () => {
    expect(secretsOf('postgresql://:s3cret@host/db')).toContain('s3cret')
    expect(secretsOf('see postgresql://u:s3cret@host/db')).toEqual(['see postgresql://u:s3cret@host/db'])
  })

  it('collects no password from a user name alone, or from an @ outside the authority', () => {
    expect(secretsOf('postgresql://role@host/db')).toEqual(['postgresql://role@host/db'])
    expect(secretsOf('postgresql://host/db?user=a:b@c')).toEqual(['postgresql://host/db?user=a:b@c'])
  })

  it('collects only the URL when it has no password', () => {
    expect(secretsOf('postgresql://role@host/db')).toEqual(['postgresql://role@host/db'])
  })

  it('collects the whole string when it is not a URL at all', () => {
    expect(secretsOf('not a url')).toEqual(['not a url'])
  })

  it('keeps the password as written when it has a malformed escape', () => {
    expect(secretsOf('postgresql://role:100%@host/db')).toEqual(['postgresql://role:100%@host/db', '100%'])
  })

  it('blanks every secret wherever it occurs, as many times as it occurs', () => {
    const url = 'postgresql://role:hunter2@host/db'
    const message = `bad ${url} for hunter2, again hunter2 (${url})`

    expect(redact(message, secretsOf(url))).toBe('bad *** for ***, again *** (***)')
  })

  it('leaves a message with no secret in it alone', () => {
    expect(redact('connect ECONNREFUSED 127.0.0.1:1', ['hunter2'])).toBe('connect ECONNREFUSED 127.0.0.1:1')
    expect(redact('anything', [])).toBe('anything')
  })
})

describe('main, with no database involved', () => {
  it('exits 2 with the usage text for a command line it does not understand', async () => {
    for (const argv of [
      [],
      ['drop'],
      ['up', '--force'],
      ['create'],
      ['create', 'a', '--test'],
      ['up', '--path', 'key.json'],
      ['master-key'],
      ['master-key', 'burn', '--path', 'key.json'],
      ['master-key', 'mint'],
      ['master-key', 'mint', '--test', '--path', 'key.json'],
      ['master-key', 'retire', '--path', 'key.json'],
      ['master-key', 'retire', 'one', '--path', 'key.json'],
      ['keygrip'],
      ['keygrip', 'burn'],
      ['keygrip', 'seed', '--test'],
      ['keygrip', 'retire']
    ]) {
      const { code, out, err } = await run(argv)

      expect(code).toBe(2)
      expect(out).toEqual([])
      expect(err).toHaveLength(2)
      expect(err[1]).toBe(USAGE)
    }
  })

  // A connection URL typed where an argument is not wanted: the refusal is printed before any secret has been read.
  it.each([
    ['up'],
    ['migrate', 'status'],
    ['master-key', 'mint', '--path', 'key.json'],
    ['keygrip', 'seed'],
    ['master-key', 'retire'],
    ['create']
  ])('prints no part of a URL typed as a stray argument to %s', async (...line) => {
    const url = 'postgresql://qpanel_role:hunter2@db.example:5432/qpanel'
    for (const argv of [
      [...line, url],
      [url, ...line],
      [...line, `--${url}`],
      [...line, `--=${url}`],
      [...line, `--test=${url}`]
    ]) {
      const { err } = await run(argv)

      expect(err.join('\n')).not.toMatch(/hunter2|qpanel_role|db\.example|postgresql/)
    }
  })

  it('exits 1 and names the variable when the URL is not set, without touching a database', async () => {
    const test = await run(['up', '--test'])
    const main_ = await run(['status'])

    expect(test).toEqual({
      code: 1,
      out: [],
      err: [expect.stringContaining('DATABASE_MIGRATOR_URL_TEST is not set.') as string]
    })
    expect(main_).toEqual({ code: 1, out: [], err: [expect.stringContaining('DATABASE_MIGRATOR_URL is not set.') as string] })
  })

  it('exits 1 on a URL that cannot be used, and prints neither the URL nor its password', async () => {
    const env = { DATABASE_MIGRATOR_URL_TEST: 'postgresql://qpanel_test_migrator:hunter2@127.0.0.1:1/qpanel_test' }

    const { code, out, err } = await run(['status', '--test'], env)

    expect(code).toBe(1)
    expect(out).toEqual([])
    expect(err).toHaveLength(1)
    expect(err[0]).toMatch(/ECONNREFUSED|EHOSTUNREACH/)
    expect(err.join('\n')).not.toContain('hunter2')
  })

  it('exits 1 on a value that is not a URL at all, and does not echo it', async () => {
    const { code, err } = await run(['up', '--test'], { DATABASE_MIGRATOR_URL_TEST: 'secret words :: hunter2' })

    expect(code).toBe(1)
    expect(err.join('\n')).not.toContain('hunter2')
  })
})

describe('main create', () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'qpanel-cli-'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes an empty migration into the folder and prints its path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T09:05:03Z'))

    const { code, out, err } = await run(['create', 'add-client-index'], {}, dir)

    const path = join(dir, '20261127090503-add-client-index.mts')
    expect({ code, out, err }).toEqual({ code: 0, out: [`Created ${path}`], err: [] })
    expect(readFileSync(path, 'utf8')).toBe(TEMPLATE)
  })

  it('exits 1 rather than overwrite a file, and says why', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T09:05:03Z'))

    const again = await run(['create', 'add-client-index'], {}, dir)

    expect(again.code).toBe(1)
    expect(again.err[0]).toContain('EEXIST')
    expect(readdirSync(dir)).toEqual(['20261127090503-add-client-index.mts'])
  })

  it('exits 1 on a name it refuses', async () => {
    const { code, err } = await run(['create', 'Bad_Name'], {}, dir)

    expect(code).toBe(1)
    expect(err).toEqual(['The migration name is not valid: use lower-case words joined by hyphens, e.g. add-client-index.'])
  })
})

describe('main master-key mint and add-version', () => {
  let root: string
  let dir: string
  let counter = 0

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qpanel-cli-masterkey-'))
  })

  beforeEach(() => {
    counter += 1
    dir = join(root, `case-${String(counter)}`)
    mkdirSync(dir, { mode: 0o700 })
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('mints a file, prints its path and its version, and nothing else', async () => {
    const path = join(dir, 'key.json')

    const { code, out, err } = await run(['master-key', 'mint', '--path', path])

    expect({ code, out, err }).toEqual({ code: 0, out: [`Created ${path}: master key version 1, current.`], err: [] })
    expect(readMasterKeyRing(path).current).toBe(1)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('exits 1 rather than overwrite a file, and says why', async () => {
    const path = join(dir, 'key.json')
    await run(['master-key', 'mint', '--path', path])
    const before = readFileSync(path, 'utf8')

    const { code, out, err } = await run(['master-key', 'mint', '--path', path])

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([expect.stringContaining('EEXIST') as string])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('exits 1 for a directory the others can write to', async () => {
    chmodSync(dir, 0o777)

    const { code, out, err } = await run(['master-key', 'mint', '--path', join(dir, 'key.json')])

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([`The directory ${dir} is writable by its group or by others: refusing to write a master key there.`])
  })

  it('adds a version to a minted file, one step of a rotation at a time', async () => {
    const path = join(dir, 'key.json')
    await run(['master-key', 'mint', '--path', path])
    const first = readMasterKeyRing(path).keys.get(1)

    const { code, out, err } = await run(['master-key', 'add-version', '--path', path])

    expect({ code, out, err }).toEqual({
      code: 0,
      out: [`Added master key version 2 to ${path} and made it current. Versions in the file: 1, 2.`],
      err: []
    })
    expect(readMasterKeyRing(path).current).toBe(2)
    expect(readMasterKeyRing(path).keys.get(1)).toEqual(first)
  })

  it('exits 1 for a file that is not there, with a message that holds no path content', async () => {
    const { code, out, err } = await run(['master-key', 'add-version', '--path', join(dir, 'missing.json')])

    expect({ code, out, err }).toEqual({ code: 1, out: [], err: ['Master key file cannot be read'] })
  })
})

describe('main master-key status, rewrap and retire, before any database', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'qpanel-cli-rewrap-'))
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function ring(name: string, versions: number[], current: number): string {
    const path = join(root, name)
    const keys = new Map(versions.map((version) => [version, Buffer.alloc(32, version)]))
    writeFileSync(path, serializeMasterKeyRing({ current, keys }), { mode: 0o600 })
    return path
  }

  it.each(['status', 'rewrap'])('stops %s on a ring it cannot read before it looks for a database', async (action) => {
    const { code, out, err } = await run(['master-key', action, '--test', '--path', join(root, 'missing.json')])

    expect({ code, out, err }).toEqual({ code: 1, out: [], err: ['Master key file cannot be read'] })
  })

  it.each([
    ['rewrap', 'main', [], 'DATABASE_URL'],
    ['rewrap', 'test', ['--test'], 'DATABASE_URL_TEST'],
    ['status', 'main', [], 'DATABASE_URL'],
    ['status', 'test', ['--test'], 'DATABASE_URL_TEST']
  ])('%s names the variable of the %s database when it has none, and prints no target', async (action, _label, flags, key) => {
    const path = ring('novar.json', [1, 2], 2)

    const { code, out, err } = await run(['master-key', action, ...flags, '--path', path], {
      DATABASE_MIGRATOR_URL: 'postgresql://not-used',
      DATABASE_MIGRATOR_URL_TEST: 'postgresql://not-used'
    })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([
      `${key} is not set. Put it in this repo's env file (template: env.example) or export it, then run again.`
    ])
  })

  it('refuses to retire the current version, or one the file does not have, without asking for a database', async () => {
    const path = ring('retire-checks.json', [1, 2], 2)

    const current = await run(['master-key', 'retire', '2', '--path', path])
    const unknown = await run(['master-key', 'retire', '9', '--test', '--path', path])

    expect(current).toEqual({
      code: 1,
      out: [],
      err: ['Key version 2 is the current one and cannot be retired: add a newer version first.']
    })
    expect(unknown).toEqual({ code: 1, out: [], err: [`${path} has no master key version 9.`] })
  })

  it('names the variable when a retirement the file allows has no database to count in, and leaves the file alone', async () => {
    const path = ring('retire-novar.json', [1, 2], 2)
    const before = readFileSync(path, 'utf8')

    const { code, out, err } = await run(['master-key', 'retire', '1', '--test', '--path', path])

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([
      "DATABASE_URL_TEST is not set. Put it in this repo's env file (template: env.example) or export it, then run again."
    ])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it.each([
    ['status', ['master-key', 'status']],
    ['rewrap', ['master-key', 'rewrap']],
    ['retire', ['master-key', 'retire', '1']]
  ])(
    'exits 1 on a database that cannot be reached, for %s, and prints neither the URL nor its password',
    async (_label, command) => {
      const path = ring('unreachable.json', [1, 2], 2)
      const before = readFileSync(path, 'utf8')
      const env = { DATABASE_URL_TEST: 'postgresql://qpanel_test_app:hunter2@127.0.0.1:1/qpanel_test' }

      const { code, out, err } = await run([...command, '--test', '--path', path], env)

      expect({ code, out }).toEqual({ code: 1, out: [] })
      expect(err).toHaveLength(1)
      expect(err[0]).toMatch(/ECONNREFUSED|EHOSTUNREACH/)
      expect(err.join('\n')).not.toContain('hunter2')
      expect(readFileSync(path, 'utf8')).toBe(before)
    }
  )

  it('exits 1 on a value that is not a URL at all, and does not echo it', async () => {
    const path = ring('notaurl.json', [1, 2], 2)

    const { code, out, err } = await run(['master-key', 'rewrap', '--test', '--path', path], {
      DATABASE_URL_TEST: 'secret words :: hunter2'
    })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toHaveLength(1)
    expect(err.join('\n')).not.toContain('hunter2')
  })
})

describe('main keygrip', () => {
  const PASSWORD = 'xx-redis-password-that-must-stay-secret'
  const prefix = 'qpanel_dev:test:cli-unit:'
  const kek = randomBytes(32).toString('base64')
  const env: NodeJS.ProcessEnv = {
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: '127.0.0.1',
    REDIS_DB1_PORT: '1',
    REDIS_DB2_HOST: '127.0.0.1',
    REDIS_DB2_PORT: '2',
    REDIS_DB3_HOST: '127.0.0.1',
    REDIS_DB3_PORT: '3',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: PASSWORD,
    REDIS_KEY: prefix,
    KEYGRIP_KEK: kek
  }

  function fake() {
    const redis = new FakeRedis()
    const openRedis: OpenRedis = () => Promise.resolve(redis)
    return { redis, openRedis }
  }

  it('seeds, rotates and retires through the command line, one key set in one hash', async () => {
    const { redis, openRedis } = fake()

    const seeded = await run(['keygrip', 'seed'], env, undefined, openRedis)
    const rotated = await run(['keygrip', 'rotate'], env, undefined, openRedis)
    const retired = await run(['keygrip', 'retire', 'k1'], env, undefined, openRedis)

    const record = await readKeygrip(redis, createKeyspace(prefix), Buffer.from(kek, 'base64'))
    expect(seeded.code + rotated.code + retired.code).toBe(0)
    expect(record.version).toBe(3)
    expect(record.keys.map((key) => key.id)).toEqual(['k2'])
    expect(retired.out).toEqual([
      `Target: Redis namespace ${prefix}`,
      `Retired key k1: version 3, fingerprint ${record.fp}.`,
      'A service that watches the key set reloads it by itself: see "keygrip status", and restart one that does not.'
    ])
    expect([seeded.err, rotated.err, retired.err]).toEqual([[], [], []])
    expect(redis.closed).toBe(3)
  })

  it('exits 1 with the library message when it refuses, for instance to seed twice', async () => {
    const { openRedis } = fake()
    await run(['keygrip', 'seed'], env, undefined, openRedis)

    const { code, err } = await run(['keygrip', 'seed'], env, undefined, openRedis)

    expect({ code, err }).toEqual({
      code: 1,
      err: ['A Keygrip key set already exists: rotate it instead of seeding it again.']
    })
  })

  it('exits 1 and names the variable when one is missing, before it opens anything', async () => {
    const { redis, openRedis } = fake()

    const { code, out, err } = await run(['keygrip', 'seed'], { ...env, REDIS_PASSWORD: undefined }, undefined, openRedis)

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([
      "REDIS_PASSWORD is not set. Put it in this repo's env file (template: env.example) or export it, then run again."
    ])
    expect(redis.hashes.size).toBe(0)
  })

  it('blanks the Redis password and the KEK out of an error from the client', async () => {
    const leaky: OpenRedis = () => Promise.reject(new Error(`WRONGPASS for ${PASSWORD}; kek ${kek}; again ${PASSWORD}`))

    const { code, err } = await run(['keygrip', 'rotate'], env, undefined, leaky)

    expect({ code, err }).toEqual({ code: 1, err: ['WRONGPASS for ***; kek ***; again ***'] })
  })

  it('reaches for the real cluster client by default, and an unreachable cluster is an error and not a hang', async () => {
    const { code, out, err } = await run(['keygrip', 'seed'], env)

    expect({ code, out }).toEqual({ code: 1, out: [`Target: Redis namespace ${prefix}`] })
    expect(err).toHaveLength(1)
    expect(err[0]).toMatch(/ECONNREFUSED|EHOSTUNREACH/)
    expect(err.join('\n')).not.toContain(PASSWORD)
    expect(err.join('\n')).not.toContain(kek)
  })
})

describe('main session-key public', () => {
  const signingKey = randomBytes(32).toString('base64')

  it('prints the public key of SESSION_SIGNING_KEY on one line, which opens what the signing key sealed', async () => {
    const { code, out, err } = await run(['session-key', 'public'], { SESSION_SIGNING_KEY: signingKey })

    const [printed] = out
    const sealed = createSessionSigner(signingKey).seal('k', { adminId: '1' })
    expect({ code, lines: out.length, err }).toEqual({ code: 0, lines: 1, err: [] })
    expect(printed).toBe(sessionVerifyKeyOf(signingKey))
    expect(createSessionVerifier(printed ?? '').open('k', sealed)).toEqual({ adminId: '1' })
  })

  it('never prints the signing key itself, and a key that is no key is refused without quoting it', async () => {
    const shown = await run(['session-key', 'public'], { SESSION_SIGNING_KEY: signingKey })
    const refused = await run(['session-key', 'public'], { SESSION_SIGNING_KEY: 'not-a-key-hunter2' })

    expect(shown.out.join('\n')).not.toContain(signingKey)
    expect({ code: refused.code, out: refused.out }).toEqual({ code: 1, out: [] })
    expect(refused.err).toHaveLength(1)
    expect(refused.err.join('\n')).not.toContain('hunter2')
  })

  it('blanks the signing key out of a failure that quotes it, as a command that read a secret does', async () => {
    const lines: string[] = []

    const code = await main(['session-key', 'public'], {
      env: { SESSION_SIGNING_KEY: signingKey },
      out: () => {
        throw new Error(`the terminal refused ${signingKey}`)
      },
      err: (line) => lines.push(line)
    })

    expect(code).toBe(1)
    expect(lines).toHaveLength(1)
    expect(lines.join('\n')).toContain('the terminal refused')
    expect(lines.join('\n')).not.toContain(signingKey)
  })

  it.each([undefined, ''])('names SESSION_SIGNING_KEY when it is %j, and prints nothing', async (value) => {
    const { code, out, err } = await run(['session-key', 'public'], { SESSION_SIGNING_KEY: value })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err.join('\n')).toContain('SESSION_SIGNING_KEY')
  })

  it('reaches no server: Infisical is not asked for anything', async () => {
    const fetch = vi.fn()

    const code = await main(['session-key', 'public'], {
      env: { SESSION_SIGNING_KEY: signingKey, INFISICAL_URL: 'https://infisical.invalid' },
      out: () => undefined,
      err: () => undefined,
      fetch
    })

    expect(code).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('main admin reset-password, before it touches a database', () => {
  const redisEnv: NodeJS.ProcessEnv = {
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: '127.0.0.1',
    REDIS_DB1_PORT: '1',
    REDIS_DB2_HOST: '127.0.0.1',
    REDIS_DB2_PORT: '2',
    REDIS_DB3_HOST: '127.0.0.1',
    REDIS_DB3_PORT: '3',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'xx-redis-password-that-must-stay-secret',
    REDIS_KEY: 'qpanel_dev:test:cli-unit:',
    SESSION_VERIFY_KEY: sessionVerifyKeyOf(randomBytes(32).toString('base64')),
    DATABASE_URL_TEST: 'postgresql://qpanel_test_app:hunter2@127.0.0.1:1/qpanel_test'
  }

  it('connects to the Redis cluster by default, and fails at once when no node answers, quoting no password', async () => {
    const { code, out, err } = await run(['admin', 'reset-password', '--test'], redisEnv)

    expect({ code, out }).toEqual({ code: 1, out: ['Target: Redis namespace qpanel_dev:test:cli-unit:'] })
    expect(err).toHaveLength(1)
    expect(err[0]).toMatch(/ECONNREFUSED|EHOSTUNREACH/)
    expect(err.join('\n')).not.toContain('xx-redis-password-that-must-stay-secret')
    expect(err.join('\n')).not.toContain('hunter2')
  })

  it.each(['REDIS_KEY', 'SESSION_VERIFY_KEY', 'REDIS_IS_CLUSTER', 'REDIS_USERNAME'])(
    'names %s when it is missing, and opens nothing',
    async (name) => {
      const { code, out, err } = await run(['admin', 'reset-password', '--test'], { ...redisEnv, [name]: undefined })

      expect({ code, out }).toEqual({ code: 1, out: [] })
      expect(err.join('\n')).toContain(name)
    }
  )
})
