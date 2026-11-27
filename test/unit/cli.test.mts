import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { USAGE } from '../../src/arguments.mts'
import { main, messageOf, redact, secretsOf } from '../../src/cli.mts'
import { TEMPLATE } from '../../src/create.mts'

function run(argv: string[], env: NodeJS.ProcessEnv = {}, migrationsDir?: string) {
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
    ...(migrationsDir === undefined ? {} : { migrationsDir })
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
    for (const argv of [[], ['drop'], ['up', '--force'], ['create'], ['create', 'a', '--test']]) {
      const { code, out, err } = await run(argv)

      expect(code).toBe(2)
      expect(out).toEqual([])
      expect(err).toHaveLength(2)
      expect(err[1]).toBe(USAGE)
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
    expect(err[0]).toMatch(/ECONNREFUSED/)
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
    expect(err).toEqual([
      '"Bad_Name" is not a valid migration name: use lower-case words joined by hyphens, e.g. add-client-index.'
    ])
  })
})
