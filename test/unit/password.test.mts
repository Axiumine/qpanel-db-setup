import { compare } from '@node-rs/bcrypt'
import { describe, expect, it } from 'vitest'

import { BCRYPT_ROUNDS, hashPassword } from '../../src/password.mts'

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

  it('salts it: the same password never gives the same hash twice', async () => {
    expect(await hashPassword('correct horse battery staple')).not.toBe(await hashPassword('correct horse battery staple'))
  })
})
