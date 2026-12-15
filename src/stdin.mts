/** How much of the first line is read before it is refused: a password is far shorter, and `cat /dev/zero` has no end. */
export const MAX_LINE_LENGTH = 1024

export const NO_PASSWORD = 'Standard input holds no password: pipe it in (README, "Resetting the admin password").'
export const TOO_LONG = `The first line of standard input is longer than ${String(MAX_LINE_LENGTH)} characters, which is no password.`
export const NOT_UTF8 = 'Standard input is not UTF-8 text.'
export const IS_TERMINAL =
  'Standard input is a terminal, which would show the password: pipe it in (README, "Resetting the admin password").'

/** What `process.stdin` is, as far as this file reads it. */
export type PasswordInput = AsyncIterable<string | Uint8Array> & { isTTY?: boolean }

/**
 * The first line of a stream, without its line ending: how `admin reset-password` takes the new password. A password is never an
 * argument (a command line is on `ps`, in the shell history and in a CI log) and never an environment variable: it comes in on
 * standard input, from a pipe the operator filled without an echo (`read -rs`, a password manager's CLI).
 *
 * The bytes are UTF-8 or the run is refused, whole: a half character would hash as something the operator never typed. Reading stops
 * at the first line ending, so a pipe that stays open does not hold the command.
 *
 * ⚠️ No refusal quotes anything: whatever came in may be the password with a mistake in it.
 */
export async function readFirstLine(input: AsyncIterable<string | Uint8Array>): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let ended = true

  try {
    for await (const chunk of input) {
      text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
      if (text.includes('\n') || text.length > MAX_LINE_LENGTH) {
        ended = false
        break
      }
    }
    // The stream ended: bytes of a character that never finished are an error, not a shorter password.
    if (ended) text += decoder.decode()
  } catch (error) {
    // `fatal` throws a TypeError, whose message names the encoding and nothing else.
    throw error instanceof TypeError ? new Error(NOT_UTF8) : error
  }

  const end = text.indexOf('\n')
  const line = (end === -1 ? text : text.slice(0, end)).replace(/\r$/, '')

  if (line === '') throw new Error(NO_PASSWORD)
  if (line.length > MAX_LINE_LENGTH) throw new Error(TOO_LONG)

  return line
}

/** `readFirstLine` of standard input, refused when that is a terminal: the typed password would show. */
export function readPasswordFrom(input: PasswordInput): Promise<string> {
  if (input.isTTY === true) return Promise.reject(new Error(IS_TERMINAL))

  return readFirstLine(input)
}
