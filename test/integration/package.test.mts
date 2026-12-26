import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createMigrator } from '../../src/migrator.mts'
import { describeSchema, openMigratorDatabase, resetTestDatabase } from '../support/db.mts'
import { requireEnv } from '../support/env.mts'
import { withBuildLock } from '../support/workerDatabase.mts'

// What a service's CI gets: the PACKED tarball, installed under a node_modules folder, and nothing else. The
// repo runs its .mts files as they are, and Node refuses to strip types from a file under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so the package ships compiled JavaScript. Only a real
// `npm pack` (which runs the `prepack` build), a real extraction and a real run of the installed bin prove that
// the build, the `files` list, the bin, the migrations folder it finds and the dependencies it declares are
// right. The packed bin applies the packed migrations to qpanel_test, and the schema it leaves is the one the
// committed snapshot says.

const run = promisify(execFile)

/** The repo root, which in a Stryker sandbox is the sandbox. */
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PACKAGE = '@axiumine/qpanel-db-setup'

let work: string
let installed: string
let bin: string
let db: Kysely<unknown>
let names: string[]
let role: string

interface Result {
  code: number
  stdout: string[]
  stderr: string[]
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '')

/** The installed bin, run from the consumer's folder with only the variables a service's CI exports. */
async function qpanelDbSetup(args: string[], env: NodeJS.ProcessEnv): Promise<Result> {
  try {
    const { stdout, stderr } = await run(process.execPath, [bin, ...args], { cwd: join(work, 'consumer'), env })
    return { code: 0, stdout: lines(stdout), stderr: lines(stderr) }
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string }
    return { code, stdout: lines(stdout), stderr: lines(stderr) }
  }
}

const withDatabase = (): NodeJS.ProcessEnv => ({ DATABASE_MIGRATOR_URL_TEST: requireEnv('DATABASE_MIGRATOR_URL_TEST') })

/** The files of the repo's own sources, by name, without their extension. */
const namesIn = (folder: string): string[] =>
  readdirSync(join(ROOT, folder))
    .filter((file) => file.endsWith('.mts'))
    .map((file) => file.slice(0, -'.mts'.length))
    .sort()

beforeAll(async () => {
  db = openMigratorDatabase()
  names = (await createMigrator(db).getMigrations()).map((migration) => migration.name)
  await resetTestDatabase(db)

  work = mkdtempSync(join(tmpdir(), 'qpanel-db-setup-pack-'))
  const packed = join(work, 'packed')
  mkdirSync(packed)

  // The real thing: `npm pack` runs `prepack`, which is `yarn run build`, and writes the tarball.
  // Locked: it rewrites `dist/` in the repo, which Stryker's workers share. `requireEnv` first loads the env files.
  requireEnv('DATABASE_URL_TEST')
  await withBuildLock(() =>
    run('npm', ['pack', '--pack-destination', packed], { cwd: ROOT, env: process.env, timeout: 100_000 })
  )
  const [tarball] = readdirSync(packed)
  expect(tarball, 'npm pack wrote no tarball').toBeDefined()
  const tarballPath = join(packed, tarball ?? '')

  // The tarball as a consumer's node_modules holds it, with the dependencies the package declares beside it
  // (links to the ones this repo has installed), so a dependency the build needs but package.json does not
  // declare is a missing module here as it would be in a service.
  const modules = join(work, 'consumer', 'node_modules')
  installed = join(modules, PACKAGE)
  mkdirSync(installed, { recursive: true })
  await run('tar', ['-xzf', tarballPath, '--strip-components=1', '-C', installed])
  const { dependencies } = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>
  }
  for (const dependency of Object.keys(dependencies)) {
    mkdirSync(dirname(join(modules, dependency)), { recursive: true })
    symlinkSync(join(ROOT, 'node_modules', dependency), join(modules, dependency), 'dir')
  }
  bin = join(installed, 'dist', 'src', 'bin.mjs')

  role = (await sql<{ role: string }>`SELECT current_user AS role`.execute(db)).rows[0]?.role ?? ''
}, 240_000)

afterAll(async () => {
  await db.destroy()
  rmSync(work, { recursive: true, force: true })
})

describe('the packed tarball of @axiumine/qpanel-db-setup', () => {
  it('holds exactly the compiled sources, the compiled migrations, the SQL and Redis setup scripts, and the package files', () => {
    const files: string[] = []
    const walk = (folder: string): void => {
      for (const entry of readdirSync(join(installed, folder), { withFileTypes: true })) {
        const path = join(folder, entry.name)
        if (entry.isDirectory()) walk(path)
        else files.push(path)
      }
    }
    walk('')

    expect(files.sort()).toEqual(
      [
        'CHANGELOG.md',
        'LICENSE',
        'README.md',
        'package.json',
        'redis/bootstrap-acl.sh',
        'sql/bootstrap.sql',
        ...namesIn('src').map((name) => `dist/src/${name}.mjs`),
        ...namesIn('migrations').map((name) => `dist/migrations/${name}.mjs`)
      ].sort()
    )
    expect(files.filter((file) => file.endsWith('.mts') || file.endsWith('.map') || file.startsWith('.'))).toEqual([])
  })

  it('has the bin executable, a compiled one with its shebang, and the setup scripts as in the repo', () => {
    expect(statSync(bin).mode & 0o111).not.toBe(0)
    expect(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true)
    for (const file of ['sql/bootstrap.sql', 'redis/bootstrap-acl.sh']) {
      expect(readFileSync(join(installed, file), 'utf8'), file).toBe(readFileSync(join(ROOT, file), 'utf8'))
    }
  })

  it('is the public, licensed package a service installs: its name, its bin, no private flag, public access', () => {
    const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
      bin: string | Record<string, string>
    }

    // npm packs a single bin that is named like the package as the bare path; either way the command is `qpanel-db-setup`.
    const command = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin['qpanel-db-setup']
    expect(command?.replace(/^\.\//, '')).toBe('dist/src/bin.mjs')
    expect(manifest).toMatchObject({
      name: PACKAGE,
      license: 'AGPL-3.0-or-later',
      type: 'module',
      publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
      engines: { node: '^26.13.1' }
    })
    expect(manifest).not.toHaveProperty('private')
    expect(existsSync(join(installed, 'LICENSE'))).toBe(true)
  })
})

describe('the repo manifest', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    bin: unknown
    packageManager: string
    scripts: Record<string, string>
  }

  // Yarn writes a single bin that is named like the package as the bare path, and puts it back at every install: an object here
  // would turn into this string in CI and the test would fail there only. npm derives the command from the scoped name.
  it('names its bin, and ships no script that publishes by hand', () => {
    expect(manifest.bin).toBe('dist/src/bin.mjs')
    expect(PACKAGE.split('/')[1]).toBe('qpanel-db-setup')
    expect(manifest.scripts).not.toHaveProperty('upload')
  })

  it('pins the package manager by hash, so corepack refuses another tarball', () => {
    expect(manifest.packageManager).toMatch(/^yarn@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/)
  })
})

describe('the installed bin against qpanel_test, as a service runs it', () => {
  it('finds the migrations inside the package, not under the working directory, and lists every one as pending', async () => {
    const { code, stdout, stderr } = await qpanelDbSetup(['migrate', 'status', '--test'], withDatabase())

    expect({ code, stderr }).toEqual({ code: 0, stderr: [] })
    expect(role).toMatch(/_migrator$/)
    expect(names.length).toBeGreaterThan(0)
    expect(stdout).toEqual([`Target: test database, as ${role}`, ...names.map((name) => `pending ${name}`)])
  })

  it('applies every compiled migration under the names the sources have, and leaves the committed schema', async () => {
    const first = await qpanelDbSetup(['migrate', 'up', '--test'], withDatabase())
    const second = await qpanelDbSetup(['migrate', 'up', '--test'], withDatabase())

    expect(first).toEqual({
      code: 0,
      stdout: [`Target: test database, as ${role}`, ...names.map((name) => `Up Success ${name}`)],
      stderr: []
    })
    expect(second).toEqual({ code: 0, stdout: [`Target: test database, as ${role}`, 'Already up to date.'], stderr: [] })

    const snapshot = readFileSync(new URL('../__snapshots__/schema.txt', import.meta.url), 'utf8')
    expect((await describeSchema(db)).join('\n') + '\n').toBe(snapshot)
  })

  it('lists them as applied, reverts the last one with down, and applies it again', async () => {
    const last = names.at(-1) ?? ''
    const target = `Target: test database, as ${role}`

    expect((await qpanelDbSetup(['migrate', 'status', '--test'], withDatabase())).stdout).toEqual([
      target,
      ...names.map((name) => `applied ${name}`)
    ])
    expect(await qpanelDbSetup(['migrate', 'down', '--test'], withDatabase())).toEqual({
      code: 0,
      stdout: [target, `Down Success ${last}`],
      stderr: []
    })
    expect(await qpanelDbSetup(['migrate', 'up', '--test'], withDatabase())).toEqual({
      code: 0,
      stdout: [target, `Up Success ${last}`],
      stderr: []
    })
  })

  it('answers a missing variable by naming it, with exit code 1 and nothing on stdout', async () => {
    expect(await qpanelDbSetup(['migrate', 'up', '--test'], {})).toEqual({
      code: 1,
      stdout: [],
      stderr: [expect.stringContaining('DATABASE_MIGRATOR_URL_TEST is not set.')]
    })
  })

  it('refuses create inside an installed copy and writes no file', async () => {
    const migrations = join(installed, 'dist', 'migrations')
    const before = readdirSync(migrations)

    const { code, stdout, stderr } = await qpanelDbSetup(['create', 'nowhere'], {})

    expect({ code, stdout }).toEqual({ code: 1, stdout: [] })
    expect(stderr).toEqual(['"create" writes a source file: run it in a checkout of qpanel-db-setup, not in an installed copy.'])
    expect(readdirSync(migrations)).toEqual(before)
  })
})
