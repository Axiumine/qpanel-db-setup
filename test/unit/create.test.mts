import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createMigration, migrationFileName, TEMPLATE } from '../../src/create.mts'

const NOW = new Date('2026-11-27T09:05:03.456Z')

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-create-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('migrationFileName', () => {
  it('is the UTC timestamp to the second, a hyphen, the name and .mts', () => {
    expect(migrationFileName('add-client-index', NOW)).toBe('20261127090503-add-client-index.mts')
  })

  it('keeps the timestamp in UTC whatever the time zone is', () => {
    expect(migrationFileName('x', new Date('2026-01-02T23:59:59.999+02:00'))).toBe('20260102215959-x.mts')
  })

  it.each(['a', 'add-index', 'add2-index3', 'create-db-instance-node'])('accepts %s', (name) => {
    expect(migrationFileName(name, NOW)).toBe(`20261127090503-${name}.mts`)
  })

  it.each([
    ['empty', ''],
    ['upper case', 'Add-index'],
    ['starts with a digit', '1-add'],
    ['starts with a hyphen', '-add'],
    ['ends with a hyphen', 'add-'],
    ['double hyphen', 'add--index'],
    ['underscore', 'add_index'],
    ['space', 'add index'],
    ['a dot', 'add.index'],
    ['a slash', '../add'],
    ['a trailing newline', 'add\n'],
    ['a leading newline', '\nadd']
  ])('refuses a name with %s', (_what, name) => {
    expect(() => migrationFileName(name, NOW)).toThrow('The migration name is not valid')
  })

  it('does not quote the name it refuses', () => {
    expect(() => migrationFileName('Bad Name', NOW)).toThrow(
      new Error('The migration name is not valid: use lower-case words joined by hyphens, e.g. add-client-index.')
    )
  })
})

describe('createMigration', () => {
  it('writes the template to a new file and returns its path', async () => {
    const path = await createMigration(dir, 'first-one', NOW)

    expect(path).toBe(join(dir, '20261127090503-first-one.mts'))
    expect(readFileSync(path, 'utf8')).toBe(TEMPLATE)
    expect(readdirSync(dir)).toContain('20261127090503-first-one.mts')
  })

  it('never overwrites an existing file', async () => {
    await createMigration(dir, 'twice', NOW)

    await expect(createMigration(dir, 'twice', NOW)).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('refuses to write into an installed copy of the package, under node_modules, and writes nothing', async () => {
    const installed = join(dir, 'node_modules', '@axiumine', 'qpanel-db-setup', 'dist', 'migrations')
    mkdirSync(installed, { recursive: true })

    await expect(createMigration(installed, 'nowhere', NOW)).rejects.toThrow(
      '"create" writes a source file: run it in a checkout of qpanel-db-setup, not in an installed copy.'
    )
    expect(readdirSync(installed)).toEqual([])
  })

  it('only refuses a folder that has a node_modules segment, not one that merely mentions the word', async () => {
    const lookalike = join(dir, 'my_node_modules_backup')
    mkdirSync(lookalike)

    expect(await createMigration(lookalike, 'fine', NOW)).toBe(join(lookalike, '20261127090503-fine.mts'))
  })

  it('writes a template that a migration provider accepts: it exports up and down', () => {
    expect(TEMPLATE).toContain('export async function up(db: Kysely<unknown>): Promise<void>')
    expect(TEMPLATE).toContain('export async function down(db: Kysely<unknown>): Promise<void>')
    expect(TEMPLATE).toContain("import { type Kysely, sql } from 'kysely'")
  })
})
