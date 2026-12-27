// Property-based tests of the command line: whatever is typed, it is understood without ambiguity or refused. Left out of
// the mutation run on purpose (vitest.mutation.config.mts).
import { basename } from 'node:path'

import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type Invocation, parseInvocation, USAGE } from '../../src/arguments.mts'
import { main } from '../../src/cli.mts'
import { migrationFileName } from '../../src/create.mts'

const COMMANDS = ['up', 'down', 'status', 'create', 'master-key', 'keygrip']

const word = fc.constantFrom('migrate', ...COMMANDS, 'mint', 'add-version', 'rewrap', 'retire', 'seed', 'rotate')
const option = fc.constantFrom('--test', '--path', '--path=key.json', '--path=', '--test=false', '--', '-t', '--force')
const integer = fc.bigInt({ min: -5n, max: 2n ** 70n }).map(String)
const token = fc.oneof(
  { weight: 6, arbitrary: word },
  { weight: 3, arbitrary: option },
  { weight: 2, arbitrary: integer },
  { weight: 2, arbitrary: fc.string({ unit: 'binary' }) }
)

const VALID_LINES: string[][] = [
  ['up'],
  ['migrate', 'status'],
  ['create', 'add-index'],
  ['master-key', 'mint', '--path', 'key.json'],
  ['master-key', 'status', '--path', 'key.json'],
  ['master-key', 'rewrap', '--path', 'key.json'],
  ['master-key', 'retire', '1', '--path', 'key.json'],
  ['keygrip', 'seed'],
  ['keygrip', 'status'],
  ['keygrip', 'undo'],
  ['keygrip', 'rewrap'],
  ['keygrip', 'retire', 'k1']
]

// A valid line with up to two tokens pushed into it: where a lenient parser would go wrong.
const nearlyValid = fc
  .tuple(fc.constantFrom(...VALID_LINES), fc.array(fc.tuple(token, fc.nat(5)), { maxLength: 2 }))
  .map(([line, extras]) => extras.reduce((all, [extra, at]) => all.toSpliced(at, 0, extra), line))

const commandLine = fc.oneof(nearlyValid, fc.array(token, { maxLength: 6 }))

/** A command line with `flag` pushed in somewhere, half of them into a valid one so that acceptance is exercised too. */
const withFlag = (...flag: string[]): fc.Arbitrary<string[]> =>
  fc
    .tuple(fc.oneof(fc.constantFrom(...VALID_LINES), commandLine), fc.nat(6))
    .map(([line, at]) => line.toSpliced(at, 0, ...flag))
    .filter((argv) => !argv.includes('--'))

/** The invocation, or `undefined` for a refusal. Anything thrown that is not an Error fails the property. */
function understood(argv: readonly string[]): Invocation | undefined {
  try {
    return parseInvocation(argv)
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return undefined
  }
}

describe('parseInvocation, for any command line', () => {
  it('answers with a known command or throws an Error', async () => {
    await fc.assert(
      fc.property(commandLine, (argv) => {
        const invocation = understood(argv)

        if (invocation !== undefined) expect(COMMANDS).toContain(invocation.command)
      })
    )
  })

  // A dropped --test would send a command meant for the test database to the main one.
  it('never drops --test: the line is refused, or the invocation targets the test database', async () => {
    await fc.assert(
      fc.property(withFlag('--test'), (argv) => {
        const invocation = understood(argv)

        if (invocation !== undefined) expect(invocation).toMatchObject({ test: true })
      })
    )
  })

  it('never ignores --path: only a master-key command accepts it', async () => {
    await fc.assert(
      fc.property(fc.oneof(withFlag('--path=other.json'), withFlag('--path', 'other.json')), (argv) => {
        const invocation = understood(argv)

        if (invocation !== undefined) expect(invocation.command).toBe('master-key')
      })
    )
  })

  // `retire` destroys a key: a version that is rounded or reinterpreted would destroy another one.
  it('takes a key version only when the number is exactly what was typed', async () => {
    const typed = fc.oneof(
      integer,
      integer.map((digits) => `0${digits}`),
      integer.map((digits) => ` ${digits}`),
      fc.constantFrom('1e3', '0x10', '1.0', '+1', '1_000', '9007199254740993', '١'),
      fc.string({ unit: 'binary' })
    )
    await fc.assert(
      fc.property(typed, (version) => {
        const invocation = understood(['master-key', 'retire', version, '--path', 'key.json'])
        if (invocation === undefined) return

        expect(invocation).toMatchObject({ command: 'master-key', action: 'retire' })
        const taken = (invocation as { version: number }).version
        expect(Number.isSafeInteger(taken) && taken > 0).toBe(true)
        expect(String(taken)).toBe(version)
      })
    )
  })
})

// A connection URL typed where an argument is not wanted (`up postgresql://user:password@host/db`) must not come back in the
// refusal: it is printed before any secret has been read, so nothing could blank it out.
describe('a refused command line, with a connection URL in it', () => {
  const password = fc.stringMatching(/^[A-Za-z0-9]{12,24}$/)
  const spelling = fc.constantFrom(
    (url: string) => url,
    (url: string) => `--${url}`,
    (url: string) => `--=${url}`,
    (url: string) => `--test=${url}`,
    (url: string) => `--path=${url}`,
    (url: string) => `-${url}`
  )

  it('never quotes any part of it', async () => {
    await fc.assert(
      fc.property(
        password,
        spelling,
        fc.oneof(fc.constantFrom(...VALID_LINES), commandLine),
        fc.nat(6),
        (secret, spell, line, at) => {
          const url = `postgresql://role:${secret}@db.example/qpanel`
          let message: string
          try {
            parseInvocation(line.toSpliced(at, 0, spell(url)))
            return
          } catch (error) {
            expect(error).toBeInstanceOf(Error)
            message = (error as Error).message
          }

          expect(message).not.toContain(secret)
          expect(message).not.toContain('db.example')
          expect(message).not.toContain('postgresql')
        }
      )
    )
  })
})

describe('a refused command line', () => {
  it('ends with exit code 2, one reason and the usage, before anything is reached', async () => {
    await fc.assert(
      fc.property(commandLine, async (argv) => {
        fc.pre(understood(argv) === undefined)
        const out: string[] = []
        const err: string[] = []
        const reached = (): never => {
          throw new Error('a refused command line reached a server')
        }

        const code = await main(argv, {
          env: {},
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          fetch: reached,
          openRedis: reached
        })

        expect(code).toBe(2)
        expect(out).toEqual([])
        expect(err).toHaveLength(2)
        expect(err[1]).toBe(USAGE)
      })
    )
  })
})

describe('migrationFileName, for any name', () => {
  const hostile = fc
    .array(fc.constantFrom('a', 'z', '1', '-', '_', '.', '..', '/', '\\', ' ', '\n', '\u0000', 'A', 'é'), { maxLength: 12 })
    .map((parts) => parts.join(''))
  const name = fc.oneof(hostile, fc.string({ unit: 'binary' }), fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/))
  const now = fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('9999-01-01T00:00:00Z'), noInvalidDate: true })

  // The name becomes a path inside the migrations folder: it must never lead out of it.
  it('refuses it, or answers one timestamped file name with no path in it', async () => {
    await fc.assert(
      fc.property(name, now, (typed, at) => {
        let file: string
        try {
          file = migrationFileName(typed, at)
        } catch (error) {
          expect(error).toBeInstanceOf(Error)
          return
        }

        expect(file).toMatch(/^\d{14}-[a-z][a-z0-9-]*\.mts$/)
        expect(basename(file)).toBe(file)
      })
    )
  })
})
