import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import type { Database } from '@axiumine/qpanel-common/db/schema'
import { type MasterKeyRing, readMasterKeyRing } from '@axiumine/qpanel-common/encryption/masterKeyRing'
import { decryptSecret, encryptSecret } from '@axiumine/qpanel-common/encryption/secretCipher'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { main } from '../../src/cli.mts'
import { rewrap } from '../../src/masterKey.mts'
import { type RewrapProgress, rewrapSecrets } from '../../src/secrets.mts'
import { emptyTables, openAppDatabase, openMigratorDatabase, rebuild } from '../support/db.mts'
import { requireEnv } from '../support/env.mts'
import {
  insertSecret,
  randomRing,
  readSecret,
  readSecretDates,
  readSecrets,
  type StoredSecret,
  withoutVersion,
  writeRingFile
} from '../support/secrets.mts'

// The master-key commands that touch the database, against qpanel_test as `qpanel_test_app` (the role they use, and
// the role the services use): re-wrapping every secret that is not on the current key version, and retiring a version.
// The secrets are encrypted by qpanel-common under rings of random keys made here, never a real one.

let migrator: Kysely<unknown>
let app: Kysely<unknown>
let typed: Kysely<Database>
let competitor: Kysely<unknown>
let role: string
let root: string
let dir: string
let counter = 0

beforeAll(async () => {
  migrator = openMigratorDatabase()
  await rebuild(migrator)
  app = openAppDatabase()
  competitor = openAppDatabase()
  typed = createDatabase({ connectionString: requireEnv('DATABASE_URL_TEST'), max: 2 })
  role = (await sql<{ role: string }>`SELECT current_user AS role`.execute(app)).rows[0]?.role ?? ''
  root = mkdtempSync(join(tmpdir(), 'qpanel-masterkey-it-'))
})

beforeEach(async () => {
  await emptyTables(migrator)
  counter += 1
  dir = join(root, `case-${String(counter)}`)
  mkdirSync(dir, { mode: 0o700 })
})

afterAll(async () => {
  await typed.destroy()
  await competitor.destroy()
  await app.destroy()
  await migrator.destroy()
  rmSync(root, { recursive: true, force: true })
})

const env = (): NodeJS.ProcessEnv => ({ DATABASE_URL_TEST: requireEnv('DATABASE_URL_TEST') })

async function run(argv: string[], withEnv: NodeJS.ProcessEnv = env()) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, {
    env: withEnv,
    out: (line) => {
      out.push(line)
    },
    err: (line) => {
      err.push(line)
    }
  })
  return { code, out, err }
}

const target = (): string => `Target: test database, as ${role}`

/** The ring of `ring`'s keys with `version` as the current one: what wrote a secret under an older version. */
const asCurrent = (ring: MasterKeyRing, version: number): MasterKeyRing => ({ current: version, keys: ring.keys })

/** The id of the n-th secret of a test that needs them in a known order. */
const idOf = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`

interface AuditRow {
  action: string
  entity_type: string | null
  entity_id: string | null
  ip: string | null
  user_agent: string | null
  detail: Record<string, unknown>
}

/** The rows of the re-wrap runs: the secrets of the fixtures leave `secret_created` rows of their own (the trigger of 0.10.0). */
async function auditEvents(): Promise<AuditRow[]> {
  return (
    await sql<AuditRow>`
      SELECT action, entity_type, entity_id, ip, user_agent, detail FROM qpanel.audit_event
      WHERE action = 'master_key_rewrapped' ORDER BY id
    `.execute(app)
  ).rows
}

/** The actions of the secret audit trigger that a test has left in the table, by action. */
async function secretAuditActions(): Promise<string[]> {
  return (
    await sql<{ action: string }>`SELECT action FROM qpanel.audit_event WHERE action LIKE 'secret\_%' ORDER BY id`.execute(app)
  ).rows.map((row) => row.action)
}

/** Flips one byte of the wrapped data key of a secret, so that it no longer opens. */
async function tamper(id: string): Promise<void> {
  await sql`UPDATE qpanel.secret SET wrapped_dek = set_byte(wrapped_dek, 20, get_byte(wrapped_dek, 20) # 255) WHERE id = ${id}`.execute(
    migrator
  )
}

/** The plaintext of every row of `before`, read back through `ring` after the run. */
function expectReadable(rows: StoredSecret[], ring: MasterKeyRing, plaintexts: Map<string, string>): void {
  for (const row of rows) {
    const plaintext = decryptSecret(ring, { id: row.id, purpose: row.purpose as 'db_account.password' }, row)
    expect(plaintext).toBe(plaintexts.get(row.id))
  }
}

/** Two key versions in a file, five secrets on the first and two on the second: the state after `add-version` and a deploy. */
async function afterAddVersion() {
  const path = join(dir, 'key.json')
  const ring1 = randomRing(1)
  writeRingFile(path, ring1)
  const plaintexts = new Map<string, string>()
  const old: StoredSecret[] = []
  for (const [index, purpose] of (
    ['db_account.password', 'app_database_user.password', 'ssh_user.otp', 'ssh_key.private_key', 'ssh_key.pin'] as const
  ).entries()) {
    const stored = await insertSecret(app, ring1, { plaintext: `old password ${String(index)} é☃`, purpose })
    plaintexts.set(stored.id, `old password ${String(index)} é☃`)
    old.push(stored)
  }
  expect((await run(['master-key', 'add-version', '--path', path], {})).code).toBe(0)
  const ring2 = readMasterKeyRing(path)
  const fresh: StoredSecret[] = []
  for (const index of [0, 1]) {
    const stored = await insertSecret(app, ring2, { plaintext: `new password ${String(index)}` })
    plaintexts.set(stored.id, `new password ${String(index)}`)
    fresh.push(stored)
  }
  return { path, ring2, old, fresh, plaintexts }
}

describe('master-key rewrap', () => {
  it('re-wraps every secret that is not on the current version, leaves the others, and keeps every value readable', async () => {
    const { path, ring2, old, fresh, plaintexts } = await afterAddVersion()
    const before = await readSecrets(app)

    const { code, out, err } = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect({ code, out, err }).toEqual({
      code: 0,
      out: [
        target(),
        'Master key ring: current version 2, versions 1, 2.',
        'Re-wrapped 5 secret(s) to key version 2.',
        'Secrets by key version: 2: 7.'
      ],
      err: []
    })
    const after = await readSecrets(app)
    expect(after).toHaveLength(7)
    for (const row of old) {
      const was = before.find((candidate) => candidate.id === row.id)
      const now = after.find((candidate) => candidate.id === row.id)
      expect(now?.keyVersion).toBe(2)
      expect(now?.wrappedDek).not.toEqual(was?.wrappedDek)
      expect(now?.ciphertext).toEqual(was?.ciphertext)
      expect(now?.iv).toEqual(was?.iv)
      expect(now?.authTag).toEqual(was?.authTag)
      expect(now?.rotatedAt).toBeInstanceOf(Date)
    }
    for (const row of fresh) {
      expect(after.find((candidate) => candidate.id === row.id)).toEqual(before.find((candidate) => candidate.id === row.id))
    }
    // The point of it all: a file that no longer has version 1 opens every secret.
    expectReadable(after, withoutVersion(ring2, 1), plaintexts)
  })

  it('never writes value_changed_at: a re-wrap is not a new value, so the age of every secret survives it', async () => {
    const { path, old, fresh } = await afterAddVersion()
    const aged = new Date('2025-01-15T10:00:00Z')
    await sql`UPDATE qpanel.secret SET value_changed_at = '2025-01-15T10:00:00Z'`.execute(migrator)
    const before = await readSecretDates(app)

    expect((await run(['master-key', 'rewrap', '--test', '--path', path])).code).toBe(0)

    const after = await readSecretDates(app)
    expect(after.size).toBe(7)
    for (const row of [...old, ...fresh]) expect(after.get(row.id)?.valueChangedAt, row.id).toEqual(aged)
    // The contrast that makes the line above mean something: the re-wrap did update the rows it re-wrapped.
    for (const row of old) {
      expect(after.get(row.id)?.updatedAt.getTime(), row.id).toBeGreaterThan(before.get(row.id)?.updatedAt.getTime() ?? Infinity)
    }
    for (const row of fresh) expect(after.get(row.id), row.id).toEqual(before.get(row.id))
  })

  it('writes one audit event for the run, with counts and no id, and none for a run that finds nothing to do', async () => {
    const { path, old, fresh } = await afterAddVersion()

    const first = await run(['master-key', 'rewrap', '--test', '--path', path])
    const afterFirst = await readSecrets(app)
    const second = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect(await auditEvents()).toEqual([
      {
        action: 'master_key_rewrapped',
        entity_type: 'secret',
        entity_id: null,
        ip: null,
        user_agent: null,
        detail: { toKeyVersion: 2, rewrapped: 5, failed: 0 }
      }
    ])
    expect(second.out).toEqual([
      target(),
      'Master key ring: current version 2, versions 1, 2.',
      'Re-wrapped 0 secret(s) to key version 2.',
      'Secrets by key version: 2: 7.'
    ])
    expect(second.code).toBe(0)
    expect(await readSecrets(app)).toEqual(afterFirst)
    expect(JSON.stringify(await auditEvents())).not.toMatch(new RegExp([...old, ...fresh].map((row) => row.id).join('|')))
    expect(first.code).toBe(0)
    // A re-wrap changes the wrapped data key, the key version and the rotation date, and not the value: the audit trigger of the
    // secrets writes nothing for it (a replaced secret is one whose ciphertext, IV or tag changed).
    expect((await secretAuditActions()).filter((action) => action !== 'secret_created')).toEqual([])
  })

  it('says there are no secrets when there are none, and writes no audit event', async () => {
    const path = join(dir, 'key.json')
    writeRingFile(path, randomRing(2))

    const { code, out, err } = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect({ code, out, err }).toEqual({
      code: 0,
      out: [
        target(),
        'Master key ring: current version 2, versions 1, 2.',
        'Re-wrapped 0 secret(s) to key version 2.',
        'Secrets by key version: none.'
      ],
      err: []
    })
    expect(await auditEvents()).toEqual([])
  })

  it('brings secrets of every older version to the current one', async () => {
    const path = join(dir, 'key.json')
    const ring3 = randomRing(3)
    writeRingFile(path, ring3)
    const plaintexts = new Map<string, string>()
    for (const version of [1, 1, 2, 2, 3]) {
      const stored = await insertSecret(app, asCurrent(ring3, version), { plaintext: `secret on ${String(version)}` })
      plaintexts.set(stored.id, `secret on ${String(version)}`)
    }

    const { code, out } = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect(code).toBe(0)
    expect(out.slice(1)).toEqual([
      'Master key ring: current version 3, versions 1, 2, 3.',
      'Re-wrapped 4 secret(s) to key version 3.',
      'Secrets by key version: 3: 5.'
    ])
    expectReadable(await readSecrets(app), withoutVersion(withoutVersion(ring3, 1), 2), plaintexts)
  })

  it('moves a secret to the current version whichever way that is, even a lower one', async () => {
    const path = join(dir, 'key.json')
    const ring2 = randomRing(2)
    writeRingFile(path, asCurrent(ring2, 1))
    const stored = await insertSecret(app, ring2, { plaintext: 'written under 2' })

    const { code, out } = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect(code).toBe(0)
    expect(out.slice(2)).toEqual(['Re-wrapped 1 secret(s) to key version 1.', 'Secrets by key version: 1: 1.'])
    const row = await readSecret(app, stored.id)
    expect(decryptSecret(withoutVersion(asCurrent(ring2, 1), 2), { id: row.id, purpose: 'db_account.password' }, row)).toBe(
      'written under 2'
    )
  })

  it('leaves a secret it cannot re-wrap as it is, goes on with the others, counts it, and fails the run', async () => {
    const path = join(dir, 'key.json')
    const ring2 = randomRing(2)
    writeRingFile(path, ring2)
    const old = asCurrent(ring2, 1)
    const good = [
      await insertSecret(app, old, { plaintext: 'good one' }),
      await insertSecret(app, old, { plaintext: 'good two' })
    ]
    const unknownVersion = await insertSecret(app, old, { plaintext: 'on a version the file lacks' })
    await sql`UPDATE qpanel.secret SET key_version = 9 WHERE id = ${unknownVersion.id}`.execute(migrator)
    const tampered = await insertSecret(app, old, { plaintext: 'tampered' })
    await tamper(tampered.id)
    const strange = await insertSecret(app, old, { plaintext: 'strange purpose' })
    await sql`UPDATE qpanel.secret SET purpose = 'something.else' WHERE id = ${strange.id}`.execute(migrator)
    const left = await insertSecret(app, old, { plaintext: 'swapped left' })
    const right = await insertSecret(app, old, { plaintext: 'swapped right' })
    await sql`
      UPDATE qpanel.secret AS s SET wrapped_dek = o.wrapped_dek
      FROM qpanel.secret AS o WHERE (s.id, o.id) IN ((${left.id}::uuid, ${right.id}::uuid), (${right.id}::uuid, ${left.id}::uuid))
    `.execute(migrator)
    const before = await readSecrets(app)

    const { code, out, err } = await run(['master-key', 'rewrap', '--test', '--path', path])

    expect(code).toBe(1)
    expect(out).toEqual([
      target(),
      'Master key ring: current version 2, versions 1, 2.',
      'Re-wrapped 2 secret(s) to key version 2.',
      'Secrets by key version: 1: 4, 2: 2, 9: 1.'
    ])
    expect(err).toEqual([
      '5 secret(s) could not be re-wrapped and were left as they are: a key version missing from this ring, or a row that does not decrypt.'
    ])
    const after = await readSecrets(app)
    for (const row of [unknownVersion, tampered, strange, left, right]) {
      expect(after.find((candidate) => candidate.id === row.id)).toEqual(before.find((candidate) => candidate.id === row.id))
    }
    for (const row of good) expect((await readSecret(app, row.id)).keyVersion).toBe(2)
    expect(await auditEvents()).toEqual([
      expect.objectContaining({ action: 'master_key_rewrapped', detail: { toKeyVersion: 2, rewrapped: 2, failed: 5 } })
    ])
    const text = [...out, ...err].join('\n')
    for (const row of before) expect(text).not.toContain(row.id)
  })

  it.each([
    ['one at a time', 1],
    ['two at a time', 2],
    ['three at a time', 3],
    ['exactly as many as there are', 7],
    ['more than there are', 100]
  ])('goes through every secret %s, the ones it cannot re-wrap included', async (_label, batchSize) => {
    const ring2 = randomRing(2)
    const old = asCurrent(ring2, 1)
    for (let n = 1; n <= 7; n += 1) await insertSecret(app, old, { id: idOf(n), plaintext: `secret ${String(n)}` })
    await tamper(idOf(2))
    await tamper(idOf(5))
    const progress: RewrapProgress = { rewrapped: 0, failed: 0 }

    await rewrapSecrets(typed, ring2, progress, batchSize)

    expect(progress).toEqual({ rewrapped: 5, failed: 2 })
    const after = await readSecrets(app)
    expect(after.map((row) => [row.id, row.keyVersion])).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((n) => [idOf(n), n === 2 || n === 5 ? 1 : 2])
    )
  })

  it('does nothing, in one look, when every secret is on the current version', async () => {
    const ring2 = randomRing(2)
    for (let n = 1; n <= 3; n += 1) await insertSecret(app, ring2, { id: idOf(n), plaintext: `secret ${String(n)}` })
    const before = await readSecrets(app)
    const progress: RewrapProgress = { rewrapped: 0, failed: 0 }

    await rewrapSecrets(typed, ring2, progress, 2)

    expect(progress).toEqual({ rewrapped: 0, failed: 0 })
    expect(await readSecrets(app)).toEqual(before)
  })

  /** A copy of the typed connection whose n-th UPDATE fails, as a connection lost in the middle of a run would. */
  function failingAtUpdate(at: number): Kysely<Database> {
    let updates = 0
    return typed.withPlugin({
      transformQuery: ({ node }) => {
        if (node.kind === 'UpdateQueryNode') {
          updates += 1
          if (updates === at) throw new Error('boom')
        }
        return node
      },
      transformResult: ({ result }) => Promise.resolve(result)
    })
  }

  it.each([
    ['in the middle of the first batch', 2, 0],
    ['at the start of the second batch', 3, 2],
    ['in the middle of the second batch', 4, 2]
  ])(
    'commits a batch whole or not at all, and the next run picks up where this one stopped: a failure %s',
    async (_label, at, committed) => {
      const ring2 = randomRing(2)
      const old = asCurrent(ring2, 1)
      for (let n = 1; n <= 5; n += 1) await insertSecret(app, old, { id: idOf(n), plaintext: `secret ${String(n)}` })
      const progress: RewrapProgress = { rewrapped: 0, failed: 0 }

      await expect(rewrapSecrets(failingAtUpdate(at), ring2, progress, 2)).rejects.toThrow('boom')

      expect(progress).toEqual({ rewrapped: committed, failed: 0 })
      const stopped = await readSecrets(app)
      expect(stopped.filter((row) => row.keyVersion === 2).map((row) => row.id)).toEqual(
        [1, 2, 3, 4, 5].slice(0, committed).map((n) => idOf(n))
      )

      const resumed: RewrapProgress = { rewrapped: 0, failed: 0 }
      await rewrapSecrets(typed, ring2, resumed, 2)

      expect(resumed).toEqual({ rewrapped: 5 - committed, failed: 0 })
      expect((await readSecrets(app)).every((row) => row.keyVersion === 2)).toBe(true)
    }
  )

  it('records in the audit trail what a failed run did commit, and the run that finishes records the rest', async () => {
    const ring2 = randomRing(2)
    const old = asCurrent(ring2, 1)
    for (let n = 1; n <= 5; n += 1) await insertSecret(app, old, { id: idOf(n), plaintext: `secret ${String(n)}` })
    const out: string[] = []
    const io = {
      out: (line: string) => {
        out.push(line)
      }
    }

    await expect(rewrap(failingAtUpdate(3), ring2, io, 2)).rejects.toThrow('boom')
    const afterFailure = await auditEvents()
    await rewrap(typed, ring2, io, 2)

    expect(afterFailure.map((event) => event.detail)).toEqual([{ toKeyVersion: 2, rewrapped: 2, failed: 0 }])
    expect((await auditEvents()).map((event) => event.detail)).toEqual([
      { toKeyVersion: 2, rewrapped: 2, failed: 0 },
      { toKeyVersion: 2, rewrapped: 3, failed: 0 }
    ])
    expect(out).toEqual([
      'Master key ring: current version 2, versions 1, 2.',
      'Master key ring: current version 2, versions 1, 2.',
      'Re-wrapped 3 secret(s) to key version 2.',
      'Secrets by key version: 2: 5.'
    ])
  })

  it('does not overwrite a secret a service changes while the run is waiting for its row', async () => {
    const ring2 = randomRing(2)
    const old = asCurrent(ring2, 1)
    for (let n = 1; n <= 4; n += 1) await insertSecret(app, old, { id: idOf(n), plaintext: `secret ${String(n)}` })
    // What a service does when the admin changes a password: a new value, under the current key version, in a transaction
    // that is still open when the run reaches the row.
    const replacement = encryptSecret(ring2, { id: idOf(3), purpose: 'db_account.password', plaintext: 'changed meanwhile' })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked!: () => void
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve
    })

    const holder = competitor.transaction().execute(async (trx) => {
      await sql`
        UPDATE qpanel.secret SET ciphertext = ${replacement.ciphertext}, iv = ${replacement.iv}, auth_tag = ${replacement.authTag},
          wrapped_dek = ${replacement.wrappedDek}, key_version = ${replacement.keyVersion}
        WHERE id = ${idOf(3)}
      `.execute(trx)
      locked()
      await released
    })
    await isLocked
    const progress: RewrapProgress = { rewrapped: 0, failed: 0 }
    const rewrapping = rewrapSecrets(typed, ring2, progress, 100)
    // Wait until the run is queued behind the open transaction (an ungranted lock), then let that one commit.
    let waits = 0
    for (; waits < 200; waits += 1) {
      const { rows } = await sql<{ waiting: string }>`SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted`.execute(
        migrator
      )
      if (Number(rows[0]?.waiting) > 0) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    release()
    await holder
    await rewrapping

    expect(waits).toBeLessThan(200)
    expect(progress).toEqual({ rewrapped: 3, failed: 0 })
    const row = await readSecret(app, idOf(3))
    expect(row).toEqual({ id: idOf(3), purpose: 'db_account.password', rotatedAt: null, ...replacement })
    expect(decryptSecret(ring2, { id: row.id, purpose: 'db_account.password' }, row)).toBe('changed meanwhile')
  })
})

describe('master-key status', () => {
  it('shows the versions, the secrets on each and how many wait for a rewrap, and changes nothing', async () => {
    const { path } = await afterAddVersion()
    const before = await readSecrets(app)

    const { code, out, err } = await run(['master-key', 'status', '--test', '--path', path])

    expect({ code, out, err }).toEqual({
      code: 0,
      out: [
        target(),
        'Master key ring: current version 2, versions 1, 2.',
        'Secrets by key version: 1: 5, 2: 2.',
        'Secrets not on the current version: 5.'
      ],
      err: []
    })
    expect(await readSecrets(app)).toEqual(before)
    expect(await auditEvents()).toEqual([])
  })

  it('says there are no secrets when there are none', async () => {
    const path = join(dir, 'key.json')
    writeRingFile(path, randomRing(2))

    const { code, out } = await run(['master-key', 'status', '--test', '--path', path])

    expect({ code, out: out.slice(2) }).toEqual({
      code: 0,
      out: ['Secrets by key version: none.', 'Secrets not on the current version: 0.']
    })
  })

  it('fails when a secret is on a version the file does not have, and counts only the ones it cannot open', async () => {
    const { path, ring2 } = await afterAddVersion()
    writeRingFile(path, withoutVersion(ring2, 1))

    const { code, out, err } = await run(['master-key', 'status', '--test', '--path', path])

    expect(code).toBe(1)
    expect(out.slice(1)).toEqual([
      'Master key ring: current version 2, versions 2.',
      'Secrets by key version: 1: 5, 2: 2.',
      'Secrets not on the current version: 5.'
    ])
    expect(err).toEqual(['5 secret(s) are on a key version this file does not have: they cannot be opened with it.'])
  })
})

describe('master-key retire', () => {
  it('refuses while a secret still uses the version, and drops it once none does, with every secret still readable', async () => {
    const { path, plaintexts } = await afterAddVersion()
    const before = readFileSync(path, 'utf8')

    const refused = await run(['master-key', 'retire', '1', '--test', '--path', path])

    expect(refused).toEqual({
      code: 1,
      out: [target()],
      err: ['5 secret(s) still use key version 1: run master-key rewrap first. The file is unchanged.']
    })
    expect(readFileSync(path, 'utf8')).toBe(before)

    expect((await run(['master-key', 'rewrap', '--test', '--path', path])).code).toBe(0)
    const retired = await run(['master-key', 'retire', '1', '--test', '--path', path])

    expect(retired).toEqual({
      code: 0,
      out: [target(), `Retired master key version 1 from ${path}. Versions left: 2.`],
      err: []
    })
    const ring = readMasterKeyRing(path)
    expect([...ring.keys.keys()]).toEqual([2])
    expectReadable(await readSecrets(app), ring, plaintexts)
  })

  it('counts the secrets of the version it is asked about and no other', async () => {
    const path = join(dir, 'key.json')
    const ring3 = randomRing(3)
    writeRingFile(path, ring3)
    await insertSecret(app, asCurrent(ring3, 2), { plaintext: 'on two' })
    await insertSecret(app, asCurrent(ring3, 2), { plaintext: 'also on two' })
    await insertSecret(app, ring3, { plaintext: 'on three' })

    const refused = await run(['master-key', 'retire', '2', '--test', '--path', path])
    const allowed = await run(['master-key', 'retire', '1', '--test', '--path', path])

    expect(refused.err).toEqual(['2 secret(s) still use key version 2: run master-key rewrap first. The file is unchanged.'])
    expect(allowed).toEqual({
      code: 0,
      out: [target(), `Retired master key version 1 from ${path}. Versions left: 2, 3.`],
      err: []
    })
  })

  it('refuses at the first secret that is left', async () => {
    const path = join(dir, 'key.json')
    const ring2 = randomRing(2)
    writeRingFile(path, ring2)
    await insertSecret(app, asCurrent(ring2, 1), { plaintext: 'the last one' })

    const { err } = await run(['master-key', 'retire', '1', '--test', '--path', path])

    expect(err).toEqual(['1 secret(s) still use key version 1: run master-key rewrap first. The file is unchanged.'])
  })
})

describe('the role of the master-key commands', () => {
  it.each([
    ['status', ['master-key', 'status']],
    ['rewrap', ['master-key', 'rewrap']],
    ['retire', ['master-key', 'retire', '1']]
  ])('refuses to run %s as the migrator, changes nothing and does not print its password', async (_label, command) => {
    const path = join(dir, 'key.json')
    const ring2 = randomRing(2)
    writeRingFile(path, ring2)
    await insertSecret(app, asCurrent(ring2, 1), { plaintext: 'untouched' })
    const before = await readSecrets(app)
    const migratorUrl = requireEnv('DATABASE_MIGRATOR_URL_TEST')
    const { password } = new URL(migratorUrl)

    const { code, out, err } = await run([...command, '--test', '--path', path], { DATABASE_URL_TEST: migratorUrl })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([
      expect.stringMatching(
        /^Refusing to run as "qpanel_[a-z]+_migrator": the master-key commands run only as a qpanel_<env>_app role\.$/
      ) as string
    ])
    expect(err.join('\n')).not.toContain(password)
    expect(await readSecrets(app)).toEqual(before)
    expect(await auditEvents()).toEqual([])
  })

  it('does not read DATABASE_URL for the test database', async () => {
    const path = join(dir, 'key.json')
    writeRingFile(path, randomRing(2))

    const { code, out, err } = await run(['master-key', 'rewrap', '--test', '--path', path], {
      DATABASE_URL: requireEnv('DATABASE_URL_TEST')
    })

    expect({ code, out }).toEqual({ code: 1, out: [] })
    expect(err).toEqual([
      "DATABASE_URL_TEST is not set. Put it in this repo's env file (template: env.example) or export it, then run again."
    ])
  })
})

describe('what a master-key command leaves behind', () => {
  /** How many sessions the app role has open on this database, this test's own included. Closed connections leave the count a moment later. */
  async function sessions(): Promise<number> {
    const { rows } = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE usename = current_user AND datname = current_database()
    `.execute(app)
    return rows[0]?.n ?? -1
  }

  /** The session count once it is down to `expected` or below (another test pool's idle connection may time out meanwhile). */
  async function settled(expected: number): Promise<number> {
    let now = await sessions()
    for (let attempt = 0; attempt < 100 && now > expected; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      now = await sessions()
    }
    return now
  }

  it.each([
    ['a status', ['master-key', 'status'], false],
    ['a rewrap that succeeds', ['master-key', 'rewrap'], false],
    ['a rewrap that fails on a secret', ['master-key', 'rewrap'], true],
    ['a retire that is refused', ['master-key', 'retire', '1'], true],
    ['a retire that is done', ['master-key', 'retire', '1'], false]
  ])('closes every connection it opened after %s', async (_label, command, leaveOne) => {
    const path = join(dir, 'key.json')
    const ring2 = randomRing(2)
    writeRingFile(path, ring2)
    if (leaveOne) {
      const stored = await insertSecret(app, asCurrent(ring2, 1), { plaintext: 'cannot be re-wrapped' })
      await tamper(stored.id)
    }
    const baseline = await sessions()

    await run([...command, '--test', '--path', path])

    expect(await settled(baseline)).toBeLessThanOrEqual(baseline)
  })
})
