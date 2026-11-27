import { parseArgs } from 'node:util'

export type Invocation = { command: 'up' | 'down' | 'status'; test: boolean } | { command: 'create'; name: string }

export const USAGE = [
  'Usage: node src/bin.mts <command> [--test]',
  '',
  '  up              apply every pending migration',
  '  down            revert the last applied migration',
  '  status          list every migration and whether it is applied',
  '  create <name>   write a new, empty migration file',
  '',
  '  --test          target the test database (DATABASE_MIGRATOR_URL_TEST) instead of DATABASE_MIGRATOR_URL'
].join('\n')

/** Reads the command line. Throws a message-only Error for anything it does not understand. */
export function parseInvocation(argv: readonly string[]): Invocation {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { test: { type: 'boolean' } }
  })
  const [command, ...rest] = positionals

  if (command === 'up' || command === 'down' || command === 'status') {
    if (rest.length > 0) throw new Error(`"${command}" takes no argument, got "${rest.join(' ')}".`)
    return { command, test: values.test === true }
  }
  if (command === 'create') {
    const [name, ...extra] = rest
    if (name === undefined || extra.length > 0) {
      throw new Error('"create" takes exactly one name, e.g. create add-client-index.')
    }
    if (values.test === true) throw new Error('"create" writes a file and touches no database, so --test makes no sense.')
    return { command, name }
  }
  throw new Error(command === undefined ? 'Missing command.' : `Unknown command "${command}".`)
}
