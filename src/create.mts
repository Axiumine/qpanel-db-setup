import { writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

const NAME_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

export const TEMPLATE = `import { type Kysely, sql } from 'kysely'

// Raw SQL, every object schema-qualified (\`qpanel.<name>\`). Never edit a migration once it is applied
// anywhere but the test database: add a new one. Write \`down\` so that it leaves the database exactly as
// \`up\` found it.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql\`
    SELECT 1
  \`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql\`
    SELECT 1
  \`.execute(db)
}
`

/** `<UTC timestamp to the second>-<name>.mts`: the timestamp keeps the folder in the order they were written. */
export function migrationFileName(name: string, now: Date): string {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`"${name}" is not a valid migration name: use lower-case words joined by hyphens, e.g. add-client-index.`)
  }
  return `${now.toISOString().replaceAll(/\D/g, '').slice(0, 14)}-${name}.mts`
}

/**
 * Writes the empty migration and returns its path. Never overwrites a file, and never writes into an installed
 * package: the folder of a copy under `node_modules` holds compiled files, and a new `.mts` file there would be
 * neither compiled nor loadable (Node does not strip types under `node_modules`).
 */
export async function createMigration(directory: string, name: string, now: Date): Promise<string> {
  if (directory.split(sep).includes('node_modules')) {
    throw new Error('"create" writes a source file: run it in a checkout of qpanel-db-setup, not in an installed copy.')
  }
  const path = join(directory, migrationFileName(name, now))
  await writeFile(path, TEMPLATE, { flag: 'wx' })
  return path
}
