import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'

import {
  addMasterKeyVersion,
  type MasterKeyRing,
  serializeMasterKeyRing
} from '@thedoctorweb_agency/qpanel-common/encryption/masterKeyRing'
import {
  type EncryptedSecret,
  encryptSecret,
  type SecretPurpose
} from '@thedoctorweb_agency/qpanel-common/encryption/secretCipher'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'

/** A ring of random keys, versions 1 to `versions`, the last one current. Never a real key: it lives in a test. */
export function randomRing(versions: number): MasterKeyRing {
  let ring: MasterKeyRing = { current: 0, keys: new Map() }
  for (let version = 1; version <= versions; version += 1) ring = addMasterKeyVersion(ring)
  return ring
}

/** The ring as a master key file at `path`, mode 0600. */
export function writeRingFile(path: string, ring: MasterKeyRing): void {
  writeFileSync(path, serializeMasterKeyRing(ring), { mode: 0o600 })
}

/** The ring with the key of `version` removed: what a service that was deployed with a later file holds. */
export function withoutVersion(ring: MasterKeyRing, version: number): MasterKeyRing {
  const keys = new Map(ring.keys)
  keys.delete(version)
  return { current: ring.current, keys }
}

/** A `secret` row as stored. */
export interface StoredSecret extends EncryptedSecret {
  id: string
  purpose: string
  rotatedAt: Date | null
}

export interface NewSecret {
  plaintext: string
  purpose?: SecretPurpose
  id?: string
}

/**
 * Encrypts a secret under `ring` (its current version) and stores it, the way a service does. Returns the id and the
 * stored columns.
 */
export async function insertSecret(db: Kysely<unknown>, ring: MasterKeyRing, secret: NewSecret): Promise<StoredSecret> {
  const id = secret.id ?? randomUUID()
  const purpose = secret.purpose ?? 'db_account.password'
  const row = encryptSecret(ring, { id, purpose, plaintext: secret.plaintext })
  await sql`
    INSERT INTO qpanel.secret (id, purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version)
    VALUES (${id}, ${purpose}, ${row.ciphertext}, ${row.iv}, ${row.authTag}, ${row.wrappedDek}, ${row.keyVersion})
  `.execute(db)
  return { id, purpose, rotatedAt: null, ...row }
}

interface RawSecret {
  id: string
  purpose: string
  ciphertext: Buffer
  iv: Buffer
  auth_tag: Buffer
  wrapped_dek: Buffer
  key_version: number
  rotated_at: Date | null
}

/** Every stored secret, by id. */
export async function readSecrets(db: Kysely<unknown>): Promise<StoredSecret[]> {
  const { rows } = await sql<RawSecret>`
    SELECT id, purpose, ciphertext, iv, auth_tag, wrapped_dek, key_version, rotated_at FROM qpanel.secret ORDER BY id
  `.execute(db)
  return rows.map((row) => ({
    id: row.id,
    purpose: row.purpose,
    ciphertext: row.ciphertext,
    iv: row.iv,
    authTag: row.auth_tag,
    wrappedDek: row.wrapped_dek,
    keyVersion: row.key_version,
    rotatedAt: row.rotated_at
  }))
}

/** The two dates of a `secret` row: when its value last changed, and when the row was last updated by anything. */
export interface SecretDates {
  valueChangedAt: Date
  updatedAt: Date
}

/** The dates of every stored secret, by id. Apart from `readSecrets`, so that a column added later does not change what every test compares. */
export async function readSecretDates(db: Kysely<unknown>): Promise<Map<string, SecretDates>> {
  const { rows } = await sql<{ id: string; value_changed_at: Date; updated_at: Date }>`
    SELECT id, value_changed_at, updated_at FROM qpanel.secret
  `.execute(db)
  return new Map(rows.map((row) => [row.id, { valueChangedAt: row.value_changed_at, updatedAt: row.updated_at }]))
}

/** One stored secret, which must exist. */
export async function readSecret(db: Kysely<unknown>, id: string): Promise<StoredSecret> {
  const found = (await readSecrets(db)).find((row) => row.id === id)
  if (found === undefined) throw new Error('the secret is not in the table')
  return found
}
