import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'

import type { Kysely } from 'kysely'
import { FileMigrationProvider, type MigrationResultSet, Migrator } from 'kysely/migration'

/** The schema every qPanel object lives in, the migrations' own bookkeeping tables included. */
export const SCHEMA = 'qpanel'

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url))

export interface Output {
  out: (line: string) => void
}

/**
 * The migrations of a folder, in file-name order. A file in that folder that is not a migration module fails
 * the run instead of being skipped: a `.sql` file or a typo in an export name would otherwise leave a
 * migration silently unapplied.
 */
export function migrationProvider(migrationFolder: string): FileMigrationProvider {
  return new FileMigrationProvider({
    fs: { readdir },
    path: { join },
    migrationFolder,
    // Through our own `import()` so that a test run loads the files through Vite, which is what lets the
    // coverage report see them. Node loads them natively, type stripping included, everywhere else.
    import: (filePath: string) => import(pathToFileURL(filePath).href),
    onFileIgnored: (fileName, reason) => {
      throw new Error(
        reason === 'Extension'
          ? `${fileName} is not a migration: only .mts files belong in the migrations folder.`
          : `${fileName} exports no "up" function, so it is not a migration.`
      )
    }
  })
}

/** Kysely's migrator over a folder (the real one by default), bookkeeping in `qpanel.kysely_migration`. */
export function createMigrator(db: Kysely<unknown>, migrationFolder: string = MIGRATIONS_DIR): Migrator {
  return new Migrator({ db, migrationTableSchema: SCHEMA, provider: migrationProvider(migrationFolder) })
}

/** Prints what a run did, then turns the error Kysely returns (it never throws) into a thrown one. */
export function report(resultSet: MigrationResultSet, io: Output, nothingToDo: string): void {
  const { error, results = [] } = resultSet
  for (const { direction, status, migrationName } of results) io.out(`${direction} ${status} ${migrationName}`)
  if (error !== undefined)
    throw error instanceof Error ? error : new Error(`A migration threw something that is not an Error: ${inspect(error)}`)
  if (results.length === 0) io.out(nothingToDo)
}

/** `up`, `down` (one migration) or `status` against an open migrator. */
export async function runCommand(command: 'up' | 'down' | 'status', migrator: Migrator, io: Output): Promise<void> {
  if (command === 'up') {
    report(await migrator.migrateToLatest(), io, 'Already up to date.')
  } else if (command === 'down') {
    report(await migrator.migrateDown(), io, 'Nothing to revert.')
  } else {
    for (const { name, executedAt } of await migrator.getMigrations()) {
      io.out(`${executedAt === undefined ? 'pending' : 'applied'} ${name}`)
    }
  }
}
