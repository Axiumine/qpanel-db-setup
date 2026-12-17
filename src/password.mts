import { hash } from '@node-rs/bcrypt'

/** The cost of every password hash qPanel writes (`docs/security.md`): the service writes the same, and verifies it with a bcrypt of its own. */
export const BCRYPT_ROUNDS = 14

/** bcrypt at 14 rounds, which takes a quarter of a second by design. */
export function hashPassword(password: string): Promise<string> {
  return hash(password, { cost: BCRYPT_ROUNDS })
}
