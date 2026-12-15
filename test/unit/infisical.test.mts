import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { InfisicalFetch } from '@axiumine/qpanel-common/config/infisical'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { main } from '../../src/cli.mts'
import { INFISICAL_NAMES, INFISICAL_SECRET_PATHS, INFISICAL_TEST_SECRET_PATHS } from '../../src/infisical.mts'

// Every value below is made up, and no test reaches an Infisical, a database or Redis.

const SETTINGS = {
  INFISICAL_URL: 'https://vault.invalid',
  INFISICAL_CLIENT_ID: 'identity',
  INFISICAL_CLIENT_SECRET: 'made-up identity password',
  INFISICAL_PROJECT_ID: 'project',
  INFISICAL_ENVIRONMENT: 'dev'
}

function answer(body: unknown, status = 200): ReturnType<InfisicalFetch> {
  return Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve(body) })
}

/** A made-up instance whose every folder holds `secrets`. */
function instance(secrets: Record<string, string>) {
  const folders: (string | null)[] = []
  const fetch = vi.fn<InfisicalFetch>((url, init) => {
    if (init.method === 'POST') return answer({ accessToken: 'made-up token' })

    folders.push(new URL(url).searchParams.get('secretPath'))

    return answer({ secrets: Object.entries(secrets).map(([secretKey, secretValue]) => ({ secretKey, secretValue })) })
  })

  return { fetch, folders }
}

async function run(argv: string[], env: NodeJS.ProcessEnv, fetch: InfisicalFetch, migrationsDir?: string) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, {
    env,
    fetch,
    out: (line) => {
      out.push(line)
    },
    err: (line) => {
      err.push(line)
    },
    ...(migrationsDir === undefined ? {} : { migrationsDir })
  })

  return { code, out, err }
}

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'qpanel-db-setup-infisical-'))
})

afterEach(() => {
  rmSync(folder, { recursive: true, force: true })
})

describe('what the commands take from Infisical', () => {
  it('is these variables, from these folders', () => {
    expect(INFISICAL_NAMES).toEqual([
      'DATABASE_MIGRATOR_URL',
      'DATABASE_URL',
      'KEYGRIP_KEK',
      'REDIS_IS_CLUSTER',
      'REDIS_DB1_HOST',
      'REDIS_DB1_PORT',
      'REDIS_DB2_HOST',
      'REDIS_DB2_PORT',
      'REDIS_DB3_HOST',
      'REDIS_DB3_PORT',
      'REDIS_USERNAME',
      'REDIS_PASSWORD',
      'REDIS_KEY'
    ])
    expect(INFISICAL_SECRET_PATHS).toEqual(['/shared'])
    expect(INFISICAL_TEST_SECRET_PATHS).toEqual(['/shared', '/qpanel-db-setup'])
  })
})

describe('a command that reads variables', () => {
  it.each([
    ['migrate up', ['migrate', 'up'], 'DATABASE_MIGRATOR_URL'],
    ['migrate status', ['migrate', 'status'], 'DATABASE_MIGRATOR_URL'],
    ['keygrip seed', ['keygrip', 'seed'], 'REDIS_KEY']
  ])('asks Infisical before it reads them: %s', async (_label, argv, wanted) => {
    const vault = instance({ OTHER: 'x' })
    const { code, out, err } = await run(argv, { ...SETTINGS }, vault.fetch)

    expect(code).toBe(1)
    expect(vault.folders).toEqual(['/shared'])
    expect(out).toEqual(['Infisical: loaded none; already set, left as they are: none'])
    expect(err.join('\n')).toContain(wanted)
  })

  it.each([
    ['rewrap', ['master-key', 'rewrap']],
    ['retire', ['master-key', 'retire', '1']]
  ])('asks Infisical for master-key %s too', async (_label, argv) => {
    const vault = instance({})

    await run([...argv, '--path', join(folder, 'absent.json')], { ...SETTINGS }, vault.fetch)

    expect(vault.folders).toEqual(['/shared'])
  })

  it('puts what Infisical holds in the environment, and prints names only', async () => {
    const env: NodeJS.ProcessEnv = { ...SETTINGS }
    const vault = instance({ REDIS_IS_CLUSTER: '0', DATABASE_URL_TEST: 'never given' })
    const { code, out, err } = await run(['keygrip', 'seed'], env, vault.fetch)

    expect(code).toBe(1)
    expect(env.REDIS_IS_CLUSTER).toBe('0')
    expect(env.DATABASE_URL_TEST).toBeUndefined()
    expect(out).toEqual(['Infisical: loaded REDIS_IS_CLUSTER; already set, left as they are: none'])
    expect(err).toHaveLength(1)
  })

  it('fails with the message of Infisical, and does nothing, when it refuses', async () => {
    const { code, out, err } = await run(['migrate', 'up'], { ...SETTINGS }, () => answer({}, 401))

    expect({ code, out, err }).toEqual({ code: 1, out: [], err: ['Infisical refused the login: HTTP 401'] })
  })

  it('asks nothing and prints nothing about Infisical without the settings', async () => {
    const vault = instance({})
    const { out } = await run(['migrate', 'up'], {}, vault.fetch)

    expect(vault.fetch).not.toHaveBeenCalled()
    expect(out).toEqual([])
  })
})

describe('a command that reads no variable', () => {
  it.each([
    ['create', () => ['create', 'a-step'], 0],
    ['master-key mint', () => ['master-key', 'mint', '--path', join(folder, 'ring.json')], 0],
    // It fails on the key file it is given, which is the command's own business.
    ['master-key add-version', () => ['master-key', 'add-version', '--path', join(folder, 'absent.json')], 1]
  ])('never asks Infisical: %s', async (_label, argv, expected) => {
    const vault = instance({})
    const { code } = await run(argv(), { ...SETTINGS }, vault.fetch, folder)

    expect(code).toBe(expected)
    expect(vault.fetch).not.toHaveBeenCalled()
  })
})

describe('a run against the test database', () => {
  const absent = () => ['--path', join(folder, 'absent.json')]

  it.each([
    ['migrate up', () => ['migrate', 'up'], 'DATABASE_MIGRATOR_URL_TEST'],
    ['migrate status', () => ['migrate', 'status'], 'DATABASE_MIGRATOR_URL_TEST'],
    ['master-key rewrap', () => ['master-key', 'rewrap', ...absent()], 'DATABASE_URL_TEST'],
    ['master-key retire', () => ['master-key', 'retire', '1', ...absent()], 'DATABASE_URL_TEST'],
    ['admin reset-password', () => ['admin', 'reset-password'], 'DATABASE_URL_TEST']
  ])('asks Infisical for its URL alone when that has no value: %s', async (_label, argv, name) => {
    const env: NodeJS.ProcessEnv = { ...SETTINGS }
    // A URL no driver can read: the command ends before it connects to anything.
    const held = { DATABASE_MIGRATOR_URL_TEST: 'postgresql://[', DATABASE_URL_TEST: 'postgresql://[' }
    const vault = instance({ ...held, DATABASE_URL: 'never taken', REDIS_KEY: 'never taken' })
    const { code, out } = await run([...argv(), '--test'], env, vault.fetch, folder)

    expect(code).toBe(1)
    expect(vault.folders).toEqual(['/shared', '/qpanel-db-setup'])
    expect(env).toEqual({ ...SETTINGS, [name]: 'postgresql://[' })
    expect(out[0]).toBe(`Infisical: loaded ${name}; already set, left as they are: none`)
  })

  it.each([
    ['migrate up', () => ['migrate', 'up'], 'DATABASE_MIGRATOR_URL_TEST'],
    ['master-key rewrap', () => ['master-key', 'rewrap', ...absent()], 'DATABASE_URL_TEST'],
    ['master-key retire', () => ['master-key', 'retire', '1', ...absent()], 'DATABASE_URL_TEST'],
    ['admin reset-password', () => ['admin', 'reset-password'], 'DATABASE_URL_TEST']
  ])('never asks Infisical when its URL has a value: %s', async (_label, argv, name) => {
    const vault = instance({})

    await run([...argv(), '--test'], { ...SETTINGS, [name]: 'postgresql://[' }, vault.fetch, folder)

    expect(vault.fetch).not.toHaveBeenCalled()
  })
})
