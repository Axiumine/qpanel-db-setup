import { describe, expect, it } from 'vitest'

import { parseInvocation, USAGE } from '../../src/arguments.mts'

const OPTION_REFUSAL = new Error('Unknown or malformed option: only --test and --path exist, and --path takes a file.')

describe('parseInvocation', () => {
  it.each(['up', 'down', 'status'] as const)('reads %s, against the main database by default', (command) => {
    expect(parseInvocation([command])).toEqual({ command, test: false })
  })

  it.each(['up', 'down', 'status'] as const)('reads %s --test as the test database', (command) => {
    expect(parseInvocation([command, '--test'])).toEqual({ command, test: true })
    expect(parseInvocation(['--test', command])).toEqual({ command, test: true })
  })

  it.each(['up', 'down', 'status'] as const)(
    'reads migrate %s as the same command, the way the installed package spells it',
    (command) => {
      expect(parseInvocation(['migrate', command])).toEqual({ command, test: false })
      expect(parseInvocation(['migrate', command, '--test'])).toEqual({ command, test: true })
      expect(parseInvocation(['--test', 'migrate', command])).toEqual({ command, test: true })
    }
  )

  it('refuses migrate without an action, with an unknown one, and with a command that is not a migration', () => {
    const message = '"migrate" needs an action: up, down or status.'
    expect(() => parseInvocation(['migrate'])).toThrow(message)
    expect(() => parseInvocation(['migrate', 'drop'])).toThrow(message)
    expect(() => parseInvocation(['migrate', 'create', 'name'])).toThrow(message)
    expect(() => parseInvocation(['migrate', 'migrate', 'up'])).toThrow(message)
  })

  it('refuses an argument and --path after migrate <action>, naming the action', () => {
    expect(() => parseInvocation(['migrate', 'up', 'extra', 'words'])).toThrow(
      '"up" takes no argument, but the command line has one at word 3.'
    )
    expect(() => parseInvocation(['migrate', 'down', '--path', 'key.json'])).toThrow('"down" does not take --path.')
  })

  it('reads create with its name', () => {
    expect(parseInvocation(['create', 'add-client-index'])).toEqual({ command: 'create', name: 'add-client-index' })
  })

  it('refuses a missing command', () => {
    expect(() => parseInvocation([])).toThrow('Missing command.')
  })

  it('refuses an unknown command and names its position, not the word', () => {
    expect(() => parseInvocation(['drop'])).toThrow(new Error('Unknown command at word 1.'))
  })

  it('refuses an argument where none is expected', () => {
    expect(() => parseInvocation(['up', 'extra', 'words'])).toThrow(
      '"up" takes no argument, but the command line has one at word 2.'
    )
    expect(() => parseInvocation(['--test', 'up', '--test', 'extra'])).toThrow(
      '"up" takes no argument, but the command line has one at word 2.'
    )
  })

  it('refuses create without a name, and with two', () => {
    expect(() => parseInvocation(['create'])).toThrow('"create" takes exactly one name')
    expect(() => parseInvocation(['create', 'one', 'two'])).toThrow('"create" takes exactly one name')
  })

  it('refuses --test on create, which touches no database', () => {
    expect(() => parseInvocation(['create', 'name', '--test'])).toThrow('"create" writes a file and touches no database')
  })

  it('refuses an unknown option, and a wrong value for a known one, without quoting them', () => {
    for (const argv of [
      ['up', '--force'],
      ['up', '-p'],
      ['up', '--test=yes'],
      ['master-key', 'mint', '--path']
    ]) {
      expect(() => parseInvocation(argv)).toThrow(OPTION_REFUSAL)
    }
  })

  it('refuses --path on the migration commands and on create', () => {
    expect(() => parseInvocation(['up', '--path', 'key.json'])).toThrow('"up" does not take --path.')
    expect(() => parseInvocation(['status', '--path', 'key.json'])).toThrow('"status" does not take --path.')
    expect(() => parseInvocation(['create', 'name', '--path', 'key.json'])).toThrow('"create" does not take --path.')
  })

  it('has a usage text that lists every command and the options, one per line', () => {
    expect(USAGE.split('\n')).toEqual([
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
    ])
  })
})

describe('parseInvocation, master-key', () => {
  it.each(['mint', 'add-version'] as const)('reads master-key %s with its file', (action) => {
    expect(parseInvocation(['master-key', action, '--path', '/etc/qpanel/key.json'])).toEqual({
      command: 'master-key',
      action,
      path: '/etc/qpanel/key.json'
    })
    expect(parseInvocation(['--path=/etc/qpanel/key.json', 'master-key', action])).toEqual({
      command: 'master-key',
      action,
      path: '/etc/qpanel/key.json'
    })
  })

  it('reads master-key rewrap, against the main database by default', () => {
    expect(parseInvocation(['master-key', 'rewrap', '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action: 'rewrap',
      path: 'key.json',
      test: false
    })
    expect(parseInvocation(['master-key', 'rewrap', '--test', '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action: 'rewrap',
      path: 'key.json',
      test: true
    })
  })

  it('reads master-key retire with its version as a number', () => {
    expect(parseInvocation(['master-key', 'retire', '12', '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action: 'retire',
      path: 'key.json',
      test: false,
      version: 12
    })
    expect(parseInvocation(['master-key', 'retire', '1', '--test', '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action: 'retire',
      path: 'key.json',
      test: true,
      version: 1
    })
  })

  it('refuses a missing or unknown action', () => {
    expect(() => parseInvocation(['master-key', '--path', 'key.json'])).toThrow(
      '"master-key" needs an action: mint, add-version, rewrap or retire.'
    )
    expect(() => parseInvocation(['master-key', 'burn', '--path', 'key.json'])).toThrow(
      new Error('Unknown master-key action at word 2: use mint, add-version, rewrap or retire.')
    )
  })

  it.each(['mint', 'add-version', 'rewrap', 'retire'])(
    'refuses master-key %s without a file, or with an empty one',
    (action) => {
      const operands = action === 'retire' ? ['1'] : []

      expect(() => parseInvocation(['master-key', action, ...operands])).toThrow(
        `"master-key ${action}" needs --path <file>, the master key file.`
      )
      expect(() => parseInvocation(['master-key', action, ...operands, '--path', ''])).toThrow(
        `"master-key ${action}" needs --path <file>, the master key file.`
      )
    }
  )

  it('refuses --path without a value', () => {
    expect(() => parseInvocation(['master-key', 'mint', '--path'])).toThrow(OPTION_REFUSAL)
  })

  it.each(['mint', 'add-version', 'rewrap'])('refuses an argument after master-key %s', (action) => {
    expect(() => parseInvocation(['master-key', action, 'extra', 'words', '--path', 'key.json'])).toThrow(
      `"master-key ${action}" takes no argument, but the command line has one at word 3.`
    )
  })

  it.each(['mint', 'add-version'])('refuses --test on master-key %s, which touches no database', (action) => {
    expect(() => parseInvocation(['master-key', action, '--test', '--path', 'key.json'])).toThrow(
      `"master-key ${action}" touches no database, so --test makes no sense.`
    )
  })

  it('refuses master-key retire without a version, and with two', () => {
    expect(() => parseInvocation(['master-key', 'retire', '--path', 'key.json'])).toThrow(
      '"master-key retire" takes exactly one key version, e.g. retire 1.'
    )
    expect(() => parseInvocation(['master-key', 'retire', '1', '2', '--path', 'key.json'])).toThrow(
      '"master-key retire" takes exactly one key version, e.g. retire 1.'
    )
  })

  it.each(['0', '01', '1.5', '1e3', 'two', '', ' 1', '99999999999999999999'])('refuses %j as a key version', (version) => {
    expect(() => parseInvocation(['master-key', 'retire', version, '--path', 'key.json'])).toThrow(
      new Error('Word 3 is not a key version: use a positive whole number, e.g. 1.')
    )
  })
})

describe('parseInvocation, a negative version', () => {
  it('is read as an option, and refused as one', () => {
    expect(() => parseInvocation(['master-key', 'retire', '-1', '--path', 'key.json'])).toThrow(OPTION_REFUSAL)
  })
})

describe('parseInvocation, keygrip', () => {
  it.each(['seed', 'rotate'] as const)('reads keygrip %s', (action) => {
    expect(parseInvocation(['keygrip', action])).toEqual({ command: 'keygrip', action })
  })

  it('reads keygrip retire with its id', () => {
    expect(parseInvocation(['keygrip', 'retire', 'k3'])).toEqual({ command: 'keygrip', action: 'retire', id: 'k3' })
  })

  it('refuses a missing or unknown action', () => {
    expect(() => parseInvocation(['keygrip'])).toThrow('"keygrip" needs an action: seed, rotate or retire.')
    expect(() => parseInvocation(['keygrip', 'burn'])).toThrow(
      new Error('Unknown keygrip action at word 2: use seed, rotate or retire.')
    )
  })

  it.each(['seed', 'rotate'])('refuses an argument after keygrip %s', (action) => {
    expect(() => parseInvocation(['keygrip', action, 'k1'])).toThrow(
      `"keygrip ${action}" takes no argument, but the command line has one at word 3.`
    )
  })

  it('refuses keygrip retire without an id, with an empty one, and with two', () => {
    for (const operands of [[], [''], ['k1', 'k2']]) {
      expect(() => parseInvocation(['keygrip', 'retire', ...operands])).toThrow(
        '"keygrip retire" takes exactly one key id, e.g. retire k1.'
      )
    }
  })

  it.each(['seed', 'rotate', 'retire'])(
    'refuses --test on keygrip %s, which works on the namespace REDIS_KEY names',
    (action) => {
      expect(() => parseInvocation(['keygrip', action, '--test'])).toThrow(
        `"keygrip ${action}" works on the Redis namespace REDIS_KEY names, so --test makes no sense.`
      )
    }
  )

  it.each(['seed', 'rotate', 'retire'])('refuses --path on keygrip %s', (action) => {
    expect(() => parseInvocation(['keygrip', action, '--path', 'key.json'])).toThrow(`"keygrip ${action}" does not take --path.`)
  })
})
