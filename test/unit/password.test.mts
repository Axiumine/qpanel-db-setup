import { compare } from '@node-rs/bcrypt'
import { describe, expect, it } from 'vitest'

import { BCRYPT_ROUNDS, hashPassword } from '../../src/password.mts'

/** Made by `@node-rs/bcrypt` 1.10.9 as `hash(password, 14)`, the call of 0.10.1 and of the services: a fake password, never a real one. */
const BCRYPT_1_PASSWORD = 'xx-fixture-password-not-real'
// The bcrypt hash of the made-up password above, no account's: the known answer a 2.x release must still verify.
// nosemgrep: semgrep.vendor.generic.secrets.security.detected-bcrypt-hash.detected-bcrypt-hash
const BCRYPT_1_HASH = '$2b$14$Uuf8U9iHKEUzyc7AxjmDGenotEVKaRpvbozgowalFQ1AiiGKTzbV2'

describe('hashPassword', () => {
  it('writes bcrypt at 14 rounds, the cost the services write and read', async () => {
    const hash = await hashPassword('correct horse battery staple')

    expect(BCRYPT_ROUNDS).toBe(14)
    expect(hash).toMatch(/^\$2[abxy]\$14\$[./A-Za-z0-9]{53}$/)
  })

  it('writes a hash the password verifies against, and no other password does', async () => {
    const hash = await hashPassword('correct horse battery staple')

    expect(await compare('correct horse battery staple', hash)).toBe(true)
    expect(await compare('correct horse battery stapl3', hash)).toBe(false)
  })

  it('still verifies a hash that bcrypt 1.x wrote, so a password set before the upgrade keeps working', async () => {
    expect(await compare(BCRYPT_1_PASSWORD, BCRYPT_1_HASH)).toBe(true)
    expect(await compare(`${BCRYPT_1_PASSWORD}!`, BCRYPT_1_HASH)).toBe(false)
  })

  it('salts it: the same password never gives the same hash twice', async () => {
    expect(await hashPassword('correct horse battery staple')).not.toBe(await hashPassword('correct horse battery staple'))
  })
})
