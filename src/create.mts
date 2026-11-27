import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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

/** Writes the empty migration and returns its path. Never overwrites a file. */
export async function createMigration(directory: string, name: string, now: Date): Promise<string> {
  const path = join(directory, migrationFileName(name, now))
  await writeFile(path, TEMPLATE, { flag: 'wx' })
  return path
}
