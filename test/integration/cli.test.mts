import { fileURLToPath } from 'node:url'

import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { main } from '../../src/cli.mts'
import { createMigrator } from '../../src/migrator.mts'
import { openMigratorDatabase, resetTestDatabase } from '../support/db.mts'
import { requireEnv } from '../support/env.mts'

const url = (): string => requireEnv('DATABASE_MIGRATOR_URL_TEST')

async function run(argv: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, {
    env,
    out: (line) => {
      out.push(line)
    },
    err: (line) => {
      err.push(line)
    }
  })
  return { code, out, err }
}

let names: string[]
let role: string

beforeAll(async () => {
  const db = openMigratorDatabase()
  try {
    const migrator = createMigrator(db)
    names = (await migrator.getMigrations()).map((migration) => migration.name)
    await resetTestDatabase(db)
    role = (await sql<{ role: string }>`SELECT current_user AS role`.execute(db)).rows[0]?.role ?? ''
  } finally {
    await db.destroy()
  }
})

afterAll(async () => {
  // Leave the test database migrated, like the other integration files expect to find it.
  await run(['up', '--test'], { DATABASE_MIGRATOR_URL_TEST: url() })
})

describe('the command line against the test database', () => {
  it('lists every migration as pending before the first run, and says who it is connected as', async () => {
    const { code, out, err } = await run(['status', '--test'], { DATABASE_MIGRATOR_URL_TEST: url() })

    expect({ code, err }).toEqual({ code: 0, err: [] })
    expect(role).toMatch(/_migrator$/)
    expect(out).toEqual([`Target: test database, as ${role}`, ...names.map((name) => `pending ${name}`)])
  })

  it('applies every pending migration, in order, and then has nothing left to do', async () => {
    const env = { DATABASE_MIGRATOR_URL_TEST: url() }

    const first = await run(['up', '--test'], env)
    const second = await run(['up', '--test'], env)

    expect(first).toEqual({
      code: 0,
      out: [`Target: test database, as ${role}`, ...names.map((name) => `Up Success ${name}`)],
      err: []
    })
    expect(second).toEqual({ code: 0, out: [`Target: test database, as ${role}`, 'Already up to date.'], err: [] })
  })

  it('lists them as applied once they are', async () => {
    const { out } = await run(['status', '--test'], { DATABASE_MIGRATOR_URL_TEST: url() })

    expect(out).toEqual([`Target: test database, as ${role}`, ...names.map((name) => `applied ${name}`)])
  })

  it('reverts one migration per down, the last applied first', async () => {
    const env = { DATABASE_MIGRATOR_URL_TEST: url() }
    const last = names.at(-1) ?? ''

    const down = await run(['down', '--test'], env)
    const status = await run(['status', '--test'], env)

    expect(down).toEqual({ code: 0, out: [`Target: test database, as ${role}`, `Down Success ${last}`], err: [] })
    expect(status.out.slice(-2)).toEqual([`applied ${names.at(-2) ?? ''}`, `pending ${last}`])
  })

  it('says there is nothing to revert when nothing is applied', async () => {
    const env = { DATABASE_MIGRATOR_URL_TEST: url() }
    // One migration was reverted by the previous test; revert all but the first.
    for (let step = 2; step < names.length; step += 1) await run(['down', '--test'], env)

    const { code, out } = await run(['down', '--test'], env)
    const again = await run(['down', '--test'], env)

    expect(code).toBe(0)
    expect(out).toEqual([`Target: test database, as ${role}`, `Down Success ${names[0] ?? ''}`])
    expect(again.out).toEqual([`Target: test database, as ${role}`, 'Nothing to revert.'])
  })

  it('reads DATABASE_MIGRATOR_URL when --test is absent, and calls that database the main one', async () => {
    const { code, out } = await run(['status'], { DATABASE_MIGRATOR_URL: url() })

    expect(code).toBe(0)
    expect(out[0]).toBe(`Target: main database, as ${role}`)
  })

  it('does not fall back to the main URL when --test is given', async () => {
    const { code, out, err } = await run(['status', '--test'], { DATABASE_MIGRATOR_URL: url() })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([expect.stringContaining('DATABASE_MIGRATOR_URL_TEST is not set.')])
  })

  it('refuses to run as the app role, applies nothing and does not print its password', async () => {
    const appUrl = requireEnv('DATABASE_URL_TEST')
    const { password } = new URL(appUrl)

    const { code, out, err } = await run(['up', '--test'], { DATABASE_MIGRATOR_URL_TEST: appUrl })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toHaveLength(1)
    expect(err[0]).toMatch(/^Refusing to run as "qpanel_[a-z]+_app": the migrations run only as a qpanel_<env>_migrator role\.$/)
    expect(err.join('\n')).not.toContain(password)

    const after = await run(['status', '--test'], { DATABASE_MIGRATOR_URL_TEST: url() })
    expect(after.out.slice(1).every((line) => line.startsWith('pending '))).toBe(true)
  })

  it('exits 1 with the error of Kysely, not a stack, when the folder and the database disagree', async () => {
    const env = { DATABASE_MIGRATOR_URL_TEST: url() }
    await run(['up', '--test'], env)
    const out: string[] = []
    const err: string[] = []

    const code = await main(['up', '--test'], {
      env,
      out: (line) => {
        out.push(line)
      },
      err: (line) => {
        err.push(line)
      },
      // A folder with one unrelated migration: the applied ones are missing from it.
      migrationsDir: fileURLToPath(new URL('../fixtures/migrations-valid/', import.meta.url))
    })

    expect({ code, out: out.length }).toEqual({ code: 1, out: 1 })
    expect(err).toEqual([expect.stringMatching(/corrupted migrations/i)])
  })
})
