import { checkPassword } from '@axiumine/qpanel-common/auth/credentials'
import { ADMIN_ID, type Database } from '@axiumine/qpanel-common/db/schema'
import type { Keyspace } from '@axiumine/qpanel-common/session/keyspace'
import { clearRateLimit, networkIdentity, pairIdentity, RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { revokeAllSessions } from '@axiumine/qpanel-common/session/revoke'
import { type Kysely, sql } from 'kysely'

import type { Output } from './migrator.mts'
import type { AdminRedisConnection } from './redis.mts'

/** The `audit_event.action` of a reset. */
export const RESET_AUDIT_ACTION = 'admin_password_reset'

/** What is said when Redis fails after the commit: the password is the new one already, so the way on is to run the command again. */
export const AFTER_COMMIT_FAILURE =
  'The password is reset, but ending the sessions or clearing the login counters failed: run the command again, with the same password.'

export interface AdminDeps {
  /** The new password, from standard input. */
  readPassword: () => Promise<string>
  /** bcrypt at 14 rounds in production; a cheaper cost in the tests. */
  hashPassword: (password: string) => Promise<string>
}

/**
 * `admin reset-password`: the way out of a forgotten password or a lock-out, for the one admin there is, run on a host that holds the
 * database and Redis settings. In this order, and the order is the point:
 *
 * 1. the admin row is read (the email, which the policy and the counters need): no row, no reset;
 * 2. the new password is read from standard input and held to the same policy as the web app (`checkPassword`): a refusal says the
 *    policy's sentence and nothing of the password;
 * 3. one bcrypt hash at 14 rounds, outside any transaction;
 * 4. one transaction: the hash and the time of the change are written, then the audit row (`admin_password_reset`, no address and no
 *    user agent: the database does not know the operator). The row is only committed with its audit;
 * 5. after the commit, every session of the admin ends (`revokeAllSessions`): a session opened with the old password is worth
 *    nothing. A login that was running with the old password finished or fails by itself (it re-reads the row); running the command again
 *    ends whatever it left;
 * 6. the login counters are cleared: the email's global one, and for each `--address` the one of its network and the one of the pair, so
 *    that the admin can sign in at once. Nothing is scanned for (`SCAN` is not allowed to the Redis user): an address that is not given
 *    is not cleared, and its counter ends by its own TTL within the hour.
 *
 * ⚠️ The password is never printed, logged, put in an error or an audit row: it goes to `secrets` the moment it is read, and the
 * report holds counts only. A Redis failure after the commit says so and says what is left to do (`AFTER_COMMIT_FAILURE`), and
 * quotes nothing of the failure: a second run ends whatever the first left.
 */
export async function resetAdminPassword(
  db: Kysely<Database>,
  redis: AdminRedisConnection,
  keys: Keyspace,
  addresses: readonly string[],
  deps: AdminDeps,
  io: Output,
  secrets: string[]
): Promise<void> {
  const admin = await db.selectFrom('admin').select('email').where('id', '=', Number(ADMIN_ID)).executeTakeFirst()

  if (admin === undefined) throw new Error('There is no admin account yet: open the web app and set it up first.')

  const password = await deps.readPassword()
  secrets.push(password)

  const refusal = checkPassword(password, admin.email)

  if (refusal !== null) throw new Error(refusal)

  const passwordHash = await deps.hashPassword(password)

  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable('admin')
      .set({ passwordHash, passwordChangedAt: sql<Date>`now()` })
      .where('id', '=', Number(ADMIN_ID))
      .execute()
    await trx
      .insertInto('auditEvent')
      .values({ action: RESET_AUDIT_ACTION, entityType: 'admin', entityId: ADMIN_ID, detail: JSON.stringify({}) })
      .execute()
  })
  io.out('The password of the admin is reset.')

  try {
    const ended = await revokeAllSessions(redis, keys, ADMIN_ID)
    io.out(`Ended ${String(ended)} session(s).`)

    await clearRateLimit(redis, keys, RATE_LIMITS.loginGlobal, admin.email)
    await clearRateLimit(redis, keys, RATE_LIMITS.loginEmail, admin.email)

    for (const address of addresses) {
      const network = networkIdentity(address)

      await clearRateLimit(redis, keys, RATE_LIMITS.loginIp, network)
      await clearRateLimit(redis, keys, RATE_LIMITS.loginFailure, pairIdentity(admin.email, network))
    }
  } catch {
    throw new Error(AFTER_COMMIT_FAILURE)
  }
  io.out(`Cleared the login counters of the admin's email and of ${String(addresses.length)} address(es).`)
}
