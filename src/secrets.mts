import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { MasterKeyRing } from '@thedoctorweb_agency/qpanel-common/encryption/masterKeyRing'
import { decryptSecret, type EncryptedSecret, rewrapSecret } from '@thedoctorweb_agency/qpanel-common/encryption/secretCipher'
import { type Kysely, sql, type Transaction } from 'kysely'

/** How many secrets one transaction re-wraps. A batch holds row locks, so it stays small. */
export const REWRAP_BATCH_SIZE = 100

/** The `audit_event.action` of a re-wrap run. */
export const REWRAP_AUDIT_ACTION = 'master_key_rewrapped'

/** What a re-wrap run has done so far: the secrets whose batch committed, and the ones it left alone. Counts only. */
export interface RewrapProgress {
  rewrapped: number
  failed: number
}

interface BatchResult extends RewrapProgress {
  /** The last id the batch looked at, `undefined` when there was nothing left to look at. */
  last: string | undefined
}

/**
 * One batch, inside the caller's transaction. It first reads the ids of the next secrets that are not on the current
 * key version, in id order, after `after`. A plain read: `SELECT … FOR UPDATE … LIMIT` can come back short under READ
 * COMMITTED when a row it was about to lock has just been changed, and a short batch is indistinguishable from the end.
 * Then it locks those rows and looks again at which of them still are not on the current version, so a secret that a
 * service has just written (always under the current version) is left alone instead of being overwritten with a
 * wrapped key that no longer fits its ciphertext.
 *
 * A row is re-wrapped, and the new wrap is opened again with the ring before the row is written, as `rewrapSecret`
 * advises: a data key wrapped wrongly is a secret lost. A row that cannot be unwrapped, or whose new wrap does not
 * open, is counted and left as it is. Only the two columns of the wrap, and `rotated_at`, are written: the ciphertext,
 * the IV and the tag of the value do not change.
 */
async function rewrapBatch(
  trx: Transaction<Database>,
  ring: MasterKeyRing,
  after: string | undefined,
  limit: number
): Promise<BatchResult> {
  let next = trx.selectFrom('secret').select('id').where('keyVersion', '<>', ring.current).orderBy('id').limit(limit)
  if (after !== undefined) next = next.where('id', '>', after)
  const ids = (await next.execute()).map((row) => row.id)
  const last = ids.at(-1)
  if (last === undefined) return { last, rewrapped: 0, failed: 0 }

  const rows = await trx
    .selectFrom('secret')
    .select(['id', 'purpose', 'ciphertext', 'iv', 'authTag', 'wrappedDek', 'keyVersion'])
    .where('id', 'in', ids)
    .where('keyVersion', '<>', ring.current)
    .forUpdate()
    .execute()

  const result: BatchResult = { last, rewrapped: 0, failed: 0 }
  for (const row of rows) {
    const binding = { id: row.id, purpose: row.purpose }
    let wrap: Pick<EncryptedSecret, 'wrappedDek' | 'keyVersion'>
    try {
      wrap = rewrapSecret(ring, binding, row)
      decryptSecret(ring, binding, { ...row, ...wrap })
    } catch {
      result.failed += 1
      continue
    }
    await trx
      .updateTable('secret')
      .set({ wrappedDek: wrap.wrappedDek, keyVersion: wrap.keyVersion, rotatedAt: sql<Date>`now()` })
      .where('id', '=', row.id)
      .execute()
    result.rewrapped += 1
  }
  return result
}

/**
 * Re-wraps the data key of every secret that is not on the ring's current key version, in batches of `batchSize`, one
 * transaction each, and adds to `progress` after each batch commits. So it is idempotent and resumable: a run that
 * stops half-way (the connection drops, the operator hits Ctrl-C) has committed whole batches, and the next run
 * finds the rest by the version column. A secret it cannot re-wrap is counted in `progress.failed`, skipped, and not
 * looked at again in this run, so one bad row never stops the others.
 *
 * ⚠️ The plaintext of a secret exists in this process for the instant of the check above and is never stored, printed or
 * put in an error: every message `qpanel-common` throws is fixed.
 */
export async function rewrapSecrets(
  db: Kysely<Database>,
  ring: MasterKeyRing,
  progress: RewrapProgress,
  batchSize: number = REWRAP_BATCH_SIZE
): Promise<void> {
  let after: string | undefined
  for (;;) {
    const batch = await db.transaction().execute((trx) => rewrapBatch(trx, ring, after, batchSize))
    if (batch.last === undefined) return
    progress.rewrapped += batch.rewrapped
    progress.failed += batch.failed
    after = batch.last
  }
}

/** How many secrets sit on each key version, ascending by version. A version no secret uses is absent. */
export async function countSecretsByKeyVersion(db: Kysely<Database>): Promise<Map<number, number>> {
  const rows = await db
    .selectFrom('secret')
    .select(['keyVersion', (eb) => eb.fn.countAll<string>().as('total')])
    .groupBy('keyVersion')
    .orderBy('keyVersion')
    .execute()
  return new Map(rows.map((row) => [row.keyVersion, Number(row.total)]))
}

/**
 * Appends the `audit_event` of a re-wrap run: which version the secrets went to and how many were re-wrapped or left
 * alone. No id, no key, nothing from a secret: `detail` never holds one (docs/data-model.md).
 */
export async function recordRewrap(
  db: Kysely<Database>,
  toKeyVersion: number,
  { rewrapped, failed }: RewrapProgress
): Promise<void> {
  await db
    .insertInto('auditEvent')
    .values({ action: REWRAP_AUDIT_ACTION, entityType: 'secret', detail: JSON.stringify({ toKeyVersion, rewrapped, failed }) })
    .execute()
}
