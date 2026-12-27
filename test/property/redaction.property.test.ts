// Property-based tests of what keeps a connection URL and its password out of the output. Left out of the mutation run on
// purpose (vitest.mutation.config.mts).
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { redact, secretsOf } from '../../src/cli.mts'

const urlWith = (password: string): string => `postgresql://qpanel_role:${password}@db.example:5432/qpanel_test`

// Anything but `*`: the marker is made of it, so a password of asterisks would "appear" in its own redaction.
const password = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 40 }).filter((text) => !text.includes('*'))

// What a hand-written env file may hold unescaped. `%`, `/`, `?` and `#` mean something in a URL and have to be escaped.
const unescaped = fc.stringMatching(/^[abcXYZ019 !"$&'()+,.:;<=>@[\\\]^_`{|}~-]{1,30}$/).map((text) => `p${text}w`)

const noise = fc.string({ maxLength: 20 })

// What `new URL` rewrites: a space becomes `%20`, a tab or newline is dropped, and an escape stays an escape.
const rewritten = fc.stringMatching(/^[abcXYZ019 !"$&'()+,.:;<=>@[\\\]^_`{|}~%-]{1,30}$/).map((text) => `p${text}w`)

describe('secretsOf, for any value of the variable', () => {
  const value = fc.oneof(
    fc.string({ unit: 'binary' }),
    fc.webUrl(),
    fc.string({ unit: 'binary' }).map(urlWith),
    fc.constantFrom('%', '%zz', '%E0%A4%A', '%ff').map((escape) => urlWith(`pw${escape}`))
  )

  // An empty entry would put the marker between every two characters of a message.
  it('never throws, never lists an empty string and always lists the value itself', async () => {
    await fc.assert(
      fc.property(value, (url) => {
        const secrets = secretsOf(url)

        expect(secrets).not.toContain('')
        if (url !== '') expect(secrets).toContain(url)
      })
    )
  })
})

describe('redact with secretsOf, for a password the URL parser rewrites', () => {
  it('blanks it as it was typed, escapes and spaces included', async () => {
    await fc.assert(
      fc.property(rewritten, noise, (plain, before) => {
        const url = urlWith(plain)

        const message = redact(`${before} password ${plain} refused`, secretsOf(url))

        expect(message).not.toContain(plain)
      })
    )
  })
})

describe('redact with secretsOf, for any password', () => {
  it('leaves neither the URL nor the password, escaped or decoded, in a message', async () => {
    await fc.assert(
      fc.property(password, noise, noise, (plain, before, after) => {
        const escaped = encodeURIComponent(plain)
        const url = urlWith(escaped)

        const message = redact(`${before} ${url} | ${escaped} | ${plain} ${after}`, secretsOf(url))

        expect(message).not.toContain(url)
        expect(message).not.toContain(escaped)
        expect(message).not.toContain(plain)
      })
    )
  })

  it('blanks a password written unescaped, as it was written', async () => {
    await fc.assert(
      fc.property(unescaped, noise, (plain, before) => {
        const url = urlWith(plain)

        const message = redact(`${before} ${url} | password ${plain}`, secretsOf(url))

        expect(message).not.toContain(url)
        expect(message).not.toContain(plain)
      })
    )
  })
})
