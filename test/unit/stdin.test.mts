import { describe, expect, it } from 'vitest'

import {
  IS_TERMINAL,
  MAX_LINE_LENGTH,
  NO_PASSWORD,
  NOT_UTF8,
  readFirstLine,
  readPasswordFrom,
  TOO_LONG
} from '../../src/stdin.mts'

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** A stream that hands out its chunks one by one and counts how many were taken. */
function stream(chunks: readonly (string | Uint8Array)[]) {
  const taken = { count: 0 }
  const input: AsyncIterable<string | Uint8Array> = {
    // eslint-disable-next-line @typescript-eslint/require-await -- an async generator is the shape of process.stdin
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        taken.count += 1
        yield chunk
      }
    }
  }
  return { input, taken }
}

describe('readFirstLine', () => {
  it('returns the first line without its line ending, whether the chunks are text or bytes', async () => {
    expect(await readFirstLine(stream(['correct horse\n']).input)).toBe('correct horse')
    expect(await readFirstLine(stream([bytes('correct horse\n')]).input)).toBe('correct horse')
  })

  it('returns what is typed with no line ending at the end of the stream', async () => {
    expect(await readFirstLine(stream(['correct horse']).input)).toBe('correct horse')
  })

  it('drops the carriage return of a Windows line ending, and only that one, only at the end', async () => {
    expect(await readFirstLine(stream(['correct horse\r\n']).input)).toBe('correct horse')
    expect(await readFirstLine(stream(['correct\rhorse\r\r\n']).input)).toBe('correct\rhorse\r')
  })

  it('keeps spaces, quotes and every other character as typed', async () => {
    expect(await readFirstLine(stream(['  a "quoted" $HOME \\n pass \n']).input)).toBe('  a "quoted" $HOME \\n pass ')
  })

  it('joins the chunks of one line, and ignores whatever follows the line ending', async () => {
    expect(await readFirstLine(stream(['corr', 'ect ', 'horse\nsecond line\n', 'third\n']).input)).toBe('correct horse')
  })

  it('stops reading at the line ending: a pipe that stays open does not hold the command', async () => {
    const { input, taken } = stream(['one\n', 'two\n', 'three\n'])

    expect(await readFirstLine(input)).toBe('one')
    expect(taken.count).toBe(1)
  })

  it('does not judge what follows the line ending, even bytes of a character that never finishes', async () => {
    const chunk = new Uint8Array([...bytes('correct horse\n'), 0xe2, 0x82])

    expect(await readFirstLine(stream([chunk]).input)).toBe('correct horse')
  })

  it('reads a character whose bytes arrive in two chunks', async () => {
    const euro = bytes('€')

    expect(await readFirstLine(stream([euro.slice(0, 1), euro.slice(1, 2), euro.slice(2), bytes('uro\n')]).input)).toBe('€uro')
  })

  it.each([
    ['empty', ['']],
    ['a line ending alone', ['\n']],
    ['a Windows line ending alone', ['\r\n']],
    ['no chunk at all', []],
    ['an empty first line before a second one', ['\nsecond\n']]
  ])('refuses %s, with the sentence that says how to pipe it in', async (_name, chunks) => {
    await expect(readFirstLine(stream(chunks).input)).rejects.toThrow(new Error(NO_PASSWORD))
  })

  it('accepts a line of the longest length, and refuses one character more', async () => {
    const longest = 'a'.repeat(MAX_LINE_LENGTH)

    expect(await readFirstLine(stream([`${longest}\n`]).input)).toBe(longest)
    expect(await readFirstLine(stream([longest]).input)).toBe(longest)
    await expect(readFirstLine(stream([`${longest}a\n`]).input)).rejects.toThrow(new Error(TOO_LONG))
    await expect(readFirstLine(stream([`${longest}a`]).input)).rejects.toThrow(new Error(TOO_LONG))
  })

  it('stops reading a line that has no end, instead of holding it all', async () => {
    const { input, taken } = stream(Array.from({ length: 50 }, () => 'a'.repeat(MAX_LINE_LENGTH)))

    await expect(readFirstLine(input)).rejects.toThrow(new Error(TOO_LONG))
    expect(taken.count).toBe(2)
  })

  it('refuses bytes that are not UTF-8, and a character that never ends, without quoting them', async () => {
    await expect(readFirstLine(stream([Uint8Array.of(0x70, 0xff, 0x0a)]).input)).rejects.toThrow(new Error(NOT_UTF8))
    await expect(readFirstLine(stream([bytes('pass'), bytes('€').slice(0, 2)]).input)).rejects.toThrow(new Error(NOT_UTF8))
  })

  it('does not call a failure of the stream itself a bad encoding', async () => {
    const broken = new Error('the pipe broke')
    // eslint-disable-next-line @typescript-eslint/require-await -- an async generator is the shape of process.stdin
    const input = (async function* (): AsyncGenerator<string> {
      yield 'pass'
      throw broken
    })()

    await expect(readFirstLine(input)).rejects.toBe(broken)
  })

  it('quotes nothing of what came in when it refuses', async () => {
    const typed = 'p4ss-w0rd-typed-by-mistake'
    const refusals: string[] = []

    for (const input of [stream([`\n${typed}\n`]).input, stream([`${'a'.repeat(MAX_LINE_LENGTH)}${typed}\n`]).input]) {
      refusals.push(await readFirstLine(input).then(String, (error: unknown) => String(error)))
    }

    for (const refusal of refusals) expect(refusal).not.toContain(typed)
  })
})

describe('readPasswordFrom', () => {
  it('reads the first line of a pipe, which has no isTTY, or a false one', async () => {
    expect(await readPasswordFrom(stream(['correct horse\n']).input)).toBe('correct horse')
    expect(await readPasswordFrom(Object.assign(stream(['correct horse\n']).input, { isTTY: false }))).toBe('correct horse')
  })

  it('refuses a terminal, which would show what is typed, and reads nothing from it', async () => {
    const { input, taken } = stream(['correct horse\n'])

    await expect(readPasswordFrom(Object.assign(input, { isTTY: true }))).rejects.toThrow(new Error(IS_TERMINAL))
    expect(taken.count).toBe(0)
  })
})
