import { describe, expect, it } from 'vitest'

import { parseInvocation, USAGE } from '../../src/arguments.mts'

const OPTION_REFUSAL = new Error(
  'Unknown or malformed option: only --test, --path and --address exist, and --path takes a file.'
)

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
      ['master-key', 'mint', '--path'],
      ['admin', 'reset-password', '--address']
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
      '  master-key status           show the versions of the file and how many secrets are on each; changes nothing',
      '  master-key add-version      add a key version and make it current (rotation, step 1)',
      '  master-key rewrap           re-wrap every secret that is not on the current version (step 2)',
      '  master-key retire <version> drop a key version no secret uses any more (step 3)',
      '',
      '  keygrip seed                create the cookie-signing key set in Redis, once, at the first deploy',
      '  keygrip rotate              mint a new signing key and make it the one that signs',
      '  keygrip retire <id>         drop one signing key, e.g. k1',
      '  keygrip status              show the version, the fingerprint and the version each service holds; changes nothing',
      '  keygrip undo                the way back from a rotate: the previous key signs again',
      '  keygrip rewrap              wrap the key set under a new KEK, read from KEYGRIP_KEK_NEW',
      '',
      '  session-key public          print the public key (SESSION_VERIFY_KEY) of SESSION_SIGNING_KEY, for the services that only read sessions',
      '',
      '  admin reset-password        set a new password for the admin, from standard input, end every session and clear the login',
      '                              counters (the way out of a forgotten password or a lock-out)',
      '',
      '  --path <file>               the master key file (every master-key command)',
      '  --address <ip>              a client address whose login counters are cleared (admin reset-password; repeat it)',
      '  --test                      target the test database: DATABASE_MIGRATOR_URL_TEST for up, down and status,',
      '                              DATABASE_URL_TEST for master-key status, rewrap and retire',
      '                              (without it: DATABASE_MIGRATOR_URL, and DATABASE_URL for those three)'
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

  it.each(['status', 'rewrap'] as const)('reads master-key %s, against the main database by default', (action) => {
    expect(parseInvocation(['master-key', action, '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action,
      path: 'key.json',
      test: false
    })
    expect(parseInvocation(['master-key', action, '--test', '--path', 'key.json'])).toEqual({
      command: 'master-key',
      action,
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
      '"master-key" needs an action: mint, add-version, status, rewrap or retire.'
    )
    expect(() => parseInvocation(['master-key', 'burn', '--path', 'key.json'])).toThrow(
      new Error('Unknown master-key action at word 2: use mint, add-version, status, rewrap or retire.')
    )
  })

  it.each(['mint', 'add-version', 'status', 'rewrap', 'retire'])(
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

  it.each(['mint', 'add-version', 'status', 'rewrap'])('refuses an argument after master-key %s', (action) => {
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
  it.each(['seed', 'rotate', 'status', 'undo', 'rewrap'] as const)('reads keygrip %s', (action) => {
    expect(parseInvocation(['keygrip', action])).toEqual({ command: 'keygrip', action })
  })

  it('reads keygrip retire with its id', () => {
    expect(parseInvocation(['keygrip', 'retire', 'k3'])).toEqual({ command: 'keygrip', action: 'retire', id: 'k3' })
  })

  it('refuses a missing or unknown action', () => {
    expect(() => parseInvocation(['keygrip'])).toThrow(
      '"keygrip" needs an action: seed, rotate, retire, status, undo or rewrap.'
    )
    expect(() => parseInvocation(['keygrip', 'burn'])).toThrow(
      new Error('Unknown keygrip action at word 2: use seed, rotate, retire, status, undo or rewrap.')
    )
  })

  it.each(['seed', 'rotate', 'status', 'undo', 'rewrap'])('refuses an argument after keygrip %s', (action) => {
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

  it.each(['seed', 'rotate', 'retire', 'status', 'undo', 'rewrap'])(
    'refuses --test on keygrip %s, which works on the namespace REDIS_KEY names',
    (action) => {
      expect(() => parseInvocation(['keygrip', action, '--test'])).toThrow(
        `"keygrip ${action}" works on the Redis namespace REDIS_KEY names, so --test makes no sense.`
      )
    }
  )

  it.each(['seed', 'rotate', 'retire', 'status', 'undo', 'rewrap'])('refuses --path on keygrip %s', (action) => {
    expect(() => parseInvocation(['keygrip', action, '--path', 'key.json'])).toThrow(`"keygrip ${action}" does not take --path.`)
  })
})

describe('parseInvocation, admin reset-password', () => {
  it('reads it, against the main database and with no address by default', () => {
    expect(parseInvocation(['admin', 'reset-password'])).toEqual({
      command: 'admin',
      action: 'reset-password',
      test: false,
      addresses: []
    })
  })

  it('reads --test, and every --address in the order given, IPv4 and IPv6', () => {
    expect(parseInvocation(['admin', 'reset-password', '--test', '--address', '192.0.2.7', '--address', '2001:db8::1'])).toEqual(
      {
        command: 'admin',
        action: 'reset-password',
        test: true,
        addresses: ['192.0.2.7', '2001:db8::1']
      }
    )
  })

  it.each(['', 'localhost', '192.0.2.256', '192.0.2', '2001:db8::g', '192.0.2.7/24', ' 192.0.2.7'])(
    'refuses %j as an address, without quoting it',
    (address) => {
      expect(() => parseInvocation(['admin', 'reset-password', '--address', address])).toThrow(
        new Error('--address takes an IPv4 or IPv6 address.')
      )
    }
  )

  it('refuses a missing or unknown action, and an argument after the action', () => {
    expect(() => parseInvocation(['admin'])).toThrow('"admin" needs an action: reset-password.')
    expect(() => parseInvocation(['admin', 'drop'])).toThrow('Unknown admin action at word 2: use reset-password.')
    expect(() => parseInvocation(['admin', 'reset-password', 'hunter2'])).toThrow(/^"admin reset-password" takes no argument/)
  })

  it('refuses --path, which no admin command takes', () => {
    expect(() => parseInvocation(['admin', 'reset-password', '--path', 'key.json'])).toThrow(
      '"admin reset-password" does not take --path.'
    )
  })
})

describe('parseInvocation, session-key', () => {
  it('reads session-key public', () => {
    expect(parseInvocation(['session-key', 'public'])).toEqual({ command: 'session-key', action: 'public' })
  })

  it('refuses a missing or unknown action, and an argument after the action', () => {
    expect(() => parseInvocation(['session-key'])).toThrow('"session-key" needs an action: public.')
    expect(() => parseInvocation(['session-key', 'private'])).toThrow('Unknown session-key action at word 2: use public.')
    expect(() => parseInvocation(['session-key', 'public', 'extra'])).toThrow(/^"session-key public" takes no argument/)
  })

  it('refuses --test, --path and --address: it touches no database, no file and no counter', () => {
    expect(() => parseInvocation(['session-key', 'public', '--test'])).toThrow(
      '"session-key public" touches no database, so --test makes no sense.'
    )
    expect(() => parseInvocation(['session-key', 'public', '--path', 'key.json'])).toThrow(
      '"session-key public" does not take --path.'
    )
    expect(() => parseInvocation(['session-key', 'public', '--address', '192.0.2.7'])).toThrow(
      '"session-key public" does not take --address.'
    )
  })
})

describe('parseInvocation, --address elsewhere', () => {
  it.each([
    [['up'], '"up"'],
    [['migrate', 'status'], '"status"'],
    [['create', 'name'], '"create"'],
    [['master-key', 'mint', '--path', 'key.json'], '"master-key mint"'],
    [['master-key', 'rewrap', '--path', 'key.json'], '"master-key rewrap"'],
    [['keygrip', 'seed'], '"keygrip seed"']
  ])('refuses --address on %j', (argv, name) => {
    expect(() => parseInvocation([...argv, '--address', '192.0.2.7'])).toThrow(`${name} does not take --address.`)
  })
})
