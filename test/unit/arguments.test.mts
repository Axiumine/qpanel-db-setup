import { describe, expect, it } from 'vitest'

import { parseInvocation, USAGE } from '../../src/arguments.mts'

describe('parseInvocation', () => {
  it.each(['up', 'down', 'status'] as const)('reads %s, against the main database by default', (command) => {
    expect(parseInvocation([command])).toEqual({ command, test: false })
  })

  it.each(['up', 'down', 'status'] as const)('reads %s --test as the test database', (command) => {
    expect(parseInvocation([command, '--test'])).toEqual({ command, test: true })
    expect(parseInvocation(['--test', command])).toEqual({ command, test: true })
  })

  it('reads create with its name', () => {
    expect(parseInvocation(['create', 'add-client-index'])).toEqual({ command: 'create', name: 'add-client-index' })
  })

  it('refuses a missing command', () => {
    expect(() => parseInvocation([])).toThrow('Missing command.')
  })

  it('refuses an unknown command and quotes it', () => {
    expect(() => parseInvocation(['drop'])).toThrow('Unknown command "drop".')
  })

  it('refuses an argument where none is expected', () => {
    expect(() => parseInvocation(['up', 'extra', 'words'])).toThrow('"up" takes no argument, got "extra words".')
  })

  it('refuses create without a name, and with two', () => {
    expect(() => parseInvocation(['create'])).toThrow('"create" takes exactly one name')
    expect(() => parseInvocation(['create', 'one', 'two'])).toThrow('"create" takes exactly one name')
  })

  it('refuses --test on create, which touches no database', () => {
    expect(() => parseInvocation(['create', 'name', '--test'])).toThrow('"create" writes a file and touches no database')
  })

  it('refuses an unknown option', () => {
    expect(() => parseInvocation(['up', '--force'])).toThrow(/--force/)
  })

  it('has a usage text that lists every command and the option, one per line', () => {
    expect(USAGE.split('\n')).toEqual([
      'Usage: node src/bin.mts <command> [--test]',
      '',
      '  up              apply every pending migration',
      '  down            revert the last applied migration',
      '  status          list every migration and whether it is applied',
      '  create <name>   write a new, empty migration file',
      '',
      '  --test          target the test database (DATABASE_MIGRATOR_URL_TEST) instead of DATABASE_MIGRATOR_URL'
    ])
  })
})
