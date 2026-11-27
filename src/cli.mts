import { type Invocation, parseInvocation, USAGE } from './arguments.mts'
import { createMigration } from './create.mts'
import { assertMigratorRole, openDatabase } from './database.mts'
import { createMigrator, MIGRATIONS_DIR, runCommand } from './migrator.mts'
import { resolveTarget } from './target.mts'

export interface CliContext {
  env: NodeJS.ProcessEnv
  out: (line: string) => void
  err: (line: string) => void
  migrationsDir?: string
}

/** What an error says, with the children of an AggregateError (a refused connection on every address) spelled out. */
export function messageOf(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(messageOf).join('; ')
  return error instanceof Error ? error.message : String(error)
}

/** Every string that would give the connection away: the whole URL, and its password as written and decoded. */
export function secretsOf(url: string): string[] {
  const secrets = [url]
  try {
    const { password } = new URL(url)
    secrets.push(password)
    secrets.push(decodeURIComponent(password))
  } catch {
    // Not a URL, or a malformed escape: the whole string is all there is to hide.
  }
  return secrets.filter((secret) => secret !== '')
}

/** The message with every secret blanked, whatever library put it there. */
export function redact(message: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.replaceAll(secret, '***'), message)
}

/**
 * The command line: returns the exit code, 0 done, 1 failed, 2 not understood. Output goes through `out`
 * and `err` and never includes the connection URL or its password.
 */
export async function main(argv: readonly string[], context: CliContext): Promise<number> {
  const { env, out, err, migrationsDir = MIGRATIONS_DIR } = context

  let invocation: Invocation
  try {
    invocation = parseInvocation(argv)
  } catch (error) {
    err(messageOf(error))
    err(USAGE)
    return 2
  }

  // `create` and a missing URL fail before any connection string exists, so their messages have nothing to redact.
  if (invocation.command === 'create') {
    try {
      out(`Created ${await createMigration(migrationsDir, invocation.name, new Date())}`)
      return 0
    } catch (error) {
      err(messageOf(error))
      return 1
    }
  }

  let target: ReturnType<typeof resolveTarget>
  try {
    target = resolveTarget(invocation.test, env)
  } catch (error) {
    err(messageOf(error))
    return 1
  }

  const secrets = secretsOf(target.url)
  try {
    const db = openDatabase(target.url)
    try {
      out(`Target: ${target.label} database, as ${await assertMigratorRole(db)}`)
      await runCommand(invocation.command, createMigrator(db, migrationsDir), { out })
    } finally {
      await db.destroy()
    }
    return 0
  } catch (error) {
    err(redact(messageOf(error), secrets))
    return 1
  }
}
