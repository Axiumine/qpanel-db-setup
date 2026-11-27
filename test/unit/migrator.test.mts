import { fileURLToPath } from 'node:url'

import type { MigrationResultSet } from 'kysely/migration'
import { describe, expect, it } from 'vitest'

import { migrationProvider, MIGRATIONS_DIR, report, SCHEMA } from '../../src/migrator.mts'

const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url))

function collect(): { lines: string[]; io: { out: (line: string) => void } } {
  const lines: string[] = []
  return {
    lines,
    io: {
      out: (line) => {
        lines.push(line)
      }
    }
  }
}

// The names a migration module exports, which must be `up` and, for the real ones, `down`.
const exports = (migration: object | undefined): string[] => Object.keys(migration ?? {}).sort()

describe('migrationProvider', () => {
  it('loads every migration of a folder under its file name without the extension', async () => {
    const migrations = await migrationProvider(fixture('migrations-valid')).getMigrations()

    expect(Object.keys(migrations)).toEqual(['20200101000000-first', '20200102000000-second'])
    expect(exports(migrations['20200101000000-first'])).toEqual(['down', 'up'])
    expect(exports(migrations['20200102000000-second'])).toEqual(['up'])
  })

  it('fails on a file that is not an .mts file, instead of skipping it', async () => {
    await expect(migrationProvider(fixture('migrations-not-mts')).getMigrations()).rejects.toThrow(
      '20200101000000-raw.sql is not a migration: only .mts files belong in the migrations folder.'
    )
  })

  it('fails on an .mts file that exports no up, instead of skipping it', async () => {
    await expect(migrationProvider(fixture('migrations-no-up')).getMigrations()).rejects.toThrow(
      '20200101000000-typo.mts exports no "up" function, so it is not a migration.'
    )
  })

  it('reads the real folder, which ends with a slash and holds nothing but migrations', async () => {
    const migrations = await migrationProvider(MIGRATIONS_DIR).getMigrations()

    expect(MIGRATIONS_DIR.endsWith('/migrations/')).toBe(true)
    expect(Object.keys(migrations).length).toBeGreaterThan(0)
    for (const migration of Object.values(migrations)) expect(exports(migration)).toEqual(['down', 'up'])
  })
})

describe('report', () => {
  it('prints one line per migration, in the order the run did them', () => {
    const { lines, io } = collect()
    const resultSet: MigrationResultSet = {
      results: [
        { migrationName: 'one', direction: 'Up', status: 'Success' },
        { migrationName: 'two', direction: 'Down', status: 'Success' }
      ]
    }

    report(resultSet, io, 'nothing')

    expect(lines).toEqual(['Up Success one', 'Down Success two'])
  })

  it('says so when there was nothing to do', () => {
    const { lines, io } = collect()

    report({ results: [] }, io, 'Already up to date.')
    report({}, io, 'Nothing to revert.')

    expect(lines).toEqual(['Already up to date.', 'Nothing to revert.'])
  })

  it('prints what ran, then throws the error of a failed migration', () => {
    const { lines, io } = collect()
    const failure = new Error('relation "x" already exists')
    const resultSet: MigrationResultSet = {
      error: failure,
      results: [
        { migrationName: 'one', direction: 'Up', status: 'Success' },
        { migrationName: 'two', direction: 'Up', status: 'Error' },
        { migrationName: 'three', direction: 'Up', status: 'NotExecuted' }
      ]
    }

    expect(() => {
      report(resultSet, io, 'nothing')
    }).toThrow(failure)
    expect(lines).toEqual(['Up Success one', 'Up Error two', 'Up NotExecuted three'])
  })

  it('throws an error that came before any migration ran, and prints nothing', () => {
    const { lines, io } = collect()
    const failure = new Error('corrupted migrations')

    expect(() => {
      report({ error: failure }, io, 'nothing')
    }).toThrow(failure)
    expect(lines).toEqual([])
  })

  it('turns an error that is not an Error into one', () => {
    const { io } = collect()

    expect(() => {
      report({ error: 'thrown as a string' }, io, 'nothing')
    }).toThrow("A migration threw something that is not an Error: 'thrown as a string'")
  })
})

describe('SCHEMA', () => {
  it('is the schema bootstrap.sql creates in every environment', () => {
    expect(SCHEMA).toBe('qpanel')
  })
})
