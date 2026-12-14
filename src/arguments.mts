import { parseArgs } from 'node:util'

export type MasterKeyInvocation =
  | { command: 'master-key'; action: 'mint'; path: string }
  | { command: 'master-key'; action: 'add-version'; path: string }
  | { command: 'master-key'; action: 'rewrap'; path: string; test: boolean }
  | { command: 'master-key'; action: 'retire'; path: string; test: boolean; version: number }

export type KeygripInvocation =
  | { command: 'keygrip'; action: 'seed' }
  | { command: 'keygrip'; action: 'rotate' }
  | { command: 'keygrip'; action: 'retire'; id: string }

export type Invocation =
  | { command: 'up' | 'down' | 'status'; test: boolean }
  | { command: 'create'; name: string }
  | MasterKeyInvocation
  | KeygripInvocation

export const USAGE = [
  'Usage: qpanel-db-setup <command> [options]   (in a checkout: node src/bin.mts <command> [options])',
  '',
  '  migrate up                  apply every pending migration',
  '  migrate down                revert the last applied migration',
  '  migrate status              list every migration and whether it is applied',
  '                              (a checkout also takes them without "migrate": up, down, status)',
  '  create <name>               write a new, empty migration file (in a checkout only)',
  '',
  '  master-key mint             create a master key file: one key, version 1',
  '  master-key add-version      add a key version and make it current (rotation, step 1)',
  '  master-key rewrap           re-wrap every secret that is not on the current version (step 2)',
  '  master-key retire <version> drop a key version no secret uses any more (step 3)',
  '',
  '  keygrip seed                create the cookie-signing key set in Redis, once, at the first deploy',
  '  keygrip rotate              mint a new signing key and make it the one that signs',
  '  keygrip retire <id>         drop one signing key, e.g. k1',
  '',
  '  --path <file>               the master key file (every master-key command)',
  '  --test                      target the test database: DATABASE_MIGRATOR_URL_TEST for up, down and status,',
  '                              DATABASE_URL_TEST for master-key rewrap and retire',
  '                              (without it: DATABASE_MIGRATOR_URL, and DATABASE_URL for those two)'
].join('\n')

/** A key version as the master key file writes it: a positive whole number, no sign, no leading zero. */
const KEY_VERSION_PATTERN = /^[1-9][0-9]*$/

interface Flags {
  test: boolean
  path: string | undefined
}

/**
 * A refusal names a word's position and never quotes the word: a stray argument may be a connection URL typed in the wrong
 * place (`up postgresql://user:password@host/db`), and the refusal is printed before any secret is known to blank out.
 * Words are counted without the options, from 1: the command is word 1.
 */
function refuseArguments(command: string, rest: readonly string[], firstWord: number): void {
  if (rest.length > 0) throw new Error(`"${command}" takes no argument, but the command line has one at word ${firstWord}.`)
}

function refusePath(command: string, { path }: Flags): void {
  if (path !== undefined) throw new Error(`"${command}" does not take --path.`)
}

const MIGRATION_COMMANDS = ['up', 'down', 'status'] as const

function isMigrationCommand(word: string | undefined): word is (typeof MIGRATION_COMMANDS)[number] {
  return MIGRATION_COMMANDS.some((command) => command === word)
}

function parseMigration(
  command: (typeof MIGRATION_COMMANDS)[number],
  rest: readonly string[],
  flags: Flags,
  firstWord: number
): Invocation {
  refuseArguments(command, rest, firstWord)
  refusePath(command, flags)
  return { command, test: flags.test }
}

function parseMasterKey(rest: readonly string[], { test, path }: Flags): MasterKeyInvocation {
  const [action, ...operands] = rest
  if (action === undefined) throw new Error('"master-key" needs an action: mint, add-version, rewrap or retire.')
  if (action !== 'mint' && action !== 'add-version' && action !== 'rewrap' && action !== 'retire') {
    throw new Error('Unknown master-key action at word 2: use mint, add-version, rewrap or retire.')
  }
  const name = `master-key ${action}`
  if (path === undefined || path === '') throw new Error(`"${name}" needs --path <file>, the master key file.`)

  if (action === 'retire') {
    const [version, ...extra] = operands
    if (version === undefined || extra.length > 0) {
      throw new Error(`"${name}" takes exactly one key version, e.g. retire 1.`)
    }
    if (!KEY_VERSION_PATTERN.test(version) || !Number.isSafeInteger(Number(version))) {
      throw new Error('Word 3 is not a key version: use a positive whole number, e.g. 1.')
    }
    return { command: 'master-key', action, path, test, version: Number(version) }
  }

  refuseArguments(name, operands, 3)
  if (action === 'rewrap') return { command: 'master-key', action, path, test }
  if (test) throw new Error(`"${name}" touches no database, so --test makes no sense.`)
  return { command: 'master-key', action, path }
}

function parseKeygrip(rest: readonly string[], flags: Flags): KeygripInvocation {
  const [action, ...operands] = rest
  if (action === undefined) throw new Error('"keygrip" needs an action: seed, rotate or retire.')
  if (action !== 'seed' && action !== 'rotate' && action !== 'retire') {
    throw new Error('Unknown keygrip action at word 2: use seed, rotate or retire.')
  }
  const name = `keygrip ${action}`
  refusePath(name, flags)
  if (flags.test) throw new Error(`"${name}" works on the Redis namespace REDIS_KEY names, so --test makes no sense.`)

  if (action === 'retire') {
    const [id, ...extra] = operands
    if (id === undefined || id === '' || extra.length > 0) {
      throw new Error(`"${name}" takes exactly one key id, e.g. retire k1.`)
    }
    return { command: 'keygrip', action, id }
  }

  refuseArguments(name, operands, 3)
  return { command: 'keygrip', action }
}

const OPTIONS = { test: { type: 'boolean' }, path: { type: 'string' } } as const

/** `parseArgs`, with its refusals replaced: its messages quote the option as typed, and `--=<value>` is an option whose name is a value. */
function readWords(argv: readonly string[]) {
  try {
    return parseArgs({ args: [...argv], allowPositionals: true, options: OPTIONS })
  } catch {
    throw new Error('Unknown or malformed option: only --test and --path exist, and --path takes a file.')
  }
}

/** Reads the command line. Throws a message-only Error for anything it does not understand, and never quotes a word of it. */
export function parseInvocation(argv: readonly string[]): Invocation {
  const { positionals, values } = readWords(argv)
  const [command, ...rest] = positionals
  const flags: Flags = { test: values.test === true, path: values.path }

  // `migrate up` is the spelling of the installed package; `up` alone is the one of this repo's scripts.
  if (command === 'migrate') {
    const [action, ...operands] = rest
    if (!isMigrationCommand(action)) throw new Error('"migrate" needs an action: up, down or status.')
    return parseMigration(action, operands, flags, 3)
  }
  if (isMigrationCommand(command)) return parseMigration(command, rest, flags, 2)
  if (command === 'create') {
    const [name, ...extra] = rest
    if (name === undefined || extra.length > 0) {
      throw new Error('"create" takes exactly one name, e.g. create add-client-index.')
    }
    if (flags.test) throw new Error('"create" writes a file and touches no database, so --test makes no sense.')
    refusePath(command, flags)
    return { command, name }
  }
  if (command === 'master-key') return parseMasterKey(rest, flags)
  if (command === 'keygrip') return parseKeygrip(rest, flags)
  throw new Error(command === undefined ? 'Missing command.' : 'Unknown command at word 1.')
}
