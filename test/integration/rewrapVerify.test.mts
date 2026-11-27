import { createDatabase } from '@thedoctorweb_agency/qpanel-common/db/createDatabase'
import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { type RewrapProgress, rewrapSecrets } from '../../src/secrets.mts'
import { emptyTables, openAppDatabase, openMigratorDatabase, rebuild } from '../support/db.mts'
import { requireEnv } from '../support/env.mts'
import { insertSecret, randomRing, readSecrets } from '../support/secrets.mts'

// A re-wrap that comes out wrong must never reach the table: a data key wrapped badly is a secret lost. `rewrapSecret` is
// replaced here by one that hands back a wrapped key that opens nothing (the library's own is right, so the check that
// catches the wrong one cannot be reached any other way).
vi.mock('@thedoctorweb_agency/qpanel-common/encryption/secretCipher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@thedoctorweb_agency/qpanel-common/encryption/secretCipher')>()
  return {
    ...actual,
    rewrapSecret: (...args: Parameters<typeof actual.rewrapSecret>) => ({
      ...actual.rewrapSecret(...args),
      wrappedDek: Buffer.alloc(60, 7)
    })
  }
})

let migrator: Kysely<unknown>
let app: Kysely<unknown>
let typed: Kysely<Database>

beforeAll(async () => {
  migrator = openMigratorDatabase()
  await rebuild(migrator)
  app = openAppDatabase()
  typed = createDatabase({ connectionString: requireEnv('DATABASE_URL_TEST'), max: 2 })
})

beforeEach(async () => {
  await emptyTables(migrator)
})

afterAll(async () => {
  await typed.destroy()
  await app.destroy()
  await migrator.destroy()
})

describe('rewrapSecrets, checking its own work', () => {
  it('writes nothing for a secret whose new wrap does not open it, and counts it as failed', async () => {
    const ring2 = randomRing(2)
    const old = { current: 1, keys: ring2.keys }
    await insertSecret(app, old, { plaintext: 'one' })
    await insertSecret(app, old, { plaintext: 'two' })
    const before = await readSecrets(app)
    const progress: RewrapProgress = { rewrapped: 0, failed: 0 }

    await rewrapSecrets(typed, ring2, progress)

    expect(progress).toEqual({ rewrapped: 0, failed: 2 })
    expect(await readSecrets(app)).toEqual(before)
  })
})
