// Property-based tests of how settings are read: which database a run targets, and that a refusal never quotes a value.
// Left out of the mutation run on purpose (vitest.mutation.config.mts).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { loadEnvFile } from '../../src/env.mts'
import { redisConfigFromEnv } from '../../src/redis.mts'
import { resolveAppTarget, resolveTarget } from '../../src/target.mts'

// Long random hex, so that finding one in a message can only mean it was quoted.
const secret = fc.stringMatching(/^[0-9a-f]{16,24}$/)
const maybe = (value: fc.Arbitrary<string>): fc.Arbitrary<string | undefined> => fc.option(value, { nil: undefined })
const url = fc.oneof(
  fc.constant(''),
  secret.map((hex) => `postgresql://role:${hex}@db.example/${hex}`)
)

function refusalOf(run: () => unknown): { value: unknown } | { message: string } {
  try {
    return { value: run() }
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return { message: (error as Error).message }
  }
}

function expectNoValueQuoted(message: string, env: NodeJS.ProcessEnv): void {
  for (const value of Object.values(env)) {
    if (value !== undefined && value.length >= 16) expect(message).not.toContain(value)
  }
}

describe('the database a run targets, for any set of URLs', () => {
  const environment = fc.record({
    DATABASE_URL: maybe(url),
    DATABASE_URL_TEST: maybe(url),
    DATABASE_MIGRATOR_URL: maybe(url),
    DATABASE_MIGRATOR_URL_TEST: maybe(url)
  })

  // Falling back from a missing *_TEST variable to the main one would run a test command on real data.
  it.each([
    ['migrator', resolveTarget, 'DATABASE_MIGRATOR_URL'],
    ['app', resolveAppTarget, 'DATABASE_URL']
  ] as const)(
    'is the %s URL that was asked for, or a refusal that names it and quotes nothing',
    async (_role, resolve, name) => {
      await fc.assert(
        fc.property(environment, fc.boolean(), (env, test) => {
          const key = test ? `${name}_TEST` : name
          const wanted = (env as NodeJS.ProcessEnv)[key]

          const outcome = refusalOf(() => resolve(test, env))

          if (wanted) {
            expect(outcome).toEqual({ value: { label: test ? 'test' : 'main', key, url: wanted } })
          } else {
            expect(outcome).toHaveProperty('message', expect.stringContaining(`${key} is not set.`))
            expectNoValueQuoted((outcome as { message: string }).message, env)
          }
        })
      )
    }
  )
})

describe('the Redis settings, for any partly set environment', () => {
  const setting = maybe(fc.oneof(fc.constant(''), secret))
  const environment = fc.record({
    REDIS_IS_CLUSTER: maybe(fc.oneof(fc.constantFrom('1', '0', '', 'true'), secret)),
    REDIS_DB1_HOST: setting,
    REDIS_DB1_PORT: setting,
    REDIS_DB2_HOST: setting,
    REDIS_DB2_PORT: setting,
    REDIS_DB3_HOST: setting,
    REDIS_DB3_PORT: setting,
    REDIS_USERNAME: setting,
    REDIS_PASSWORD: setting
  })

  it('answers three root nodes, or refuses without quoting any value', async () => {
    await fc.assert(
      fc.property(environment, (env) => {
        const outcome = refusalOf(() => redisConfigFromEnv(env))

        if ('message' in outcome) expectNoValueQuoted(outcome.message, env)
        else expect(outcome.value).toMatchObject({ rootNodes: { length: 3 }, password: env.REDIS_PASSWORD })
      })
    )
  })
})

describe('an env file, whatever it holds', () => {
  let directory: string
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'qpanel-env-property-'))
  })
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  const name = fc.constantFrom('DATABASE_URL', 'REDIS_PASSWORD', 'KEYGRIP_KEK', 'OTHER')
  const line = fc.oneof(
    fc.tuple(name, fc.string({ unit: 'binary', maxLength: 30 })).map(([key, value]) => `${key}=${value}`),
    fc.tuple(name, fc.constantFrom("'", '"', '`'), fc.string({ maxLength: 10 })).map(([k, quote, v]) => `${k}=${quote}${v}`),
    fc.string({ unit: 'binary', maxLength: 30 })
  )
  const content = fc.array(line, { maxLength: 8 }).map((lines) => lines.join('\n'))
  const exported: fc.Arbitrary<Record<string, string>> = fc.dictionary(name, fc.oneof(fc.constant(''), secret))

  it('never replaces an exported value, never sets an empty one, and reports exactly the names it set', async () => {
    await fc.assert(
      fc.property(content, exported, (text, before) => {
        const path = join(directory, 'env')
        writeFileSync(path, text)
        const env: NodeJS.ProcessEnv = { ...before }

        const applied = loadEnvFile(path, env)

        for (const [key, value] of Object.entries(before)) {
          if (value !== '') expect(env[key]).toBe(value)
        }
        for (const key of applied) {
          expect(before[key] ?? '').toBe('')
          expect(env[key]).toBeTruthy()
        }
        const changed = Object.keys(env).filter((key) => env[key] !== before[key])
        expect(changed.toSorted()).toEqual(applied.toSorted())
      })
    )
  })
})
