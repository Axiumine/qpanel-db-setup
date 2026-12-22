import { dirname } from 'node:path'

import type { Database } from '@axiumine/qpanel-common/db/schema'
import {
  addMasterKeyVersion,
  type MasterKeyRing,
  readMasterKeyRing,
  serializeMasterKeyRing
} from '@axiumine/qpanel-common/encryption/masterKeyRing'
import type { Kysely } from 'kysely'

import { assertPrivateDirectory, type FileOps, replaceFile, withFileLock, writeNewFile } from './masterKeyFile.mts'
import type { Output } from './migrator.mts'
import { countSecretsByKeyVersion, recordRewrap, type RewrapProgress, rewrapSecrets } from './secrets.mts'

/**
 * A ring with no key at all: the start of `mint`. `addMasterKeyVersion` gives it version 1, which becomes current.
 * It is never written, and never read back: `serializeMasterKeyRing` only sees the ring after it has a key.
 */
const NO_KEYS: MasterKeyRing = { current: 0, keys: new Map() }

/** The key versions of a ring, as the file lists them: ascending. */
function versionsOf(ring: MasterKeyRing): string {
  return [...ring.keys.keys()].join(', ')
}

/**
 * `master-key mint`: a new master key file, one random key, version 1, current. Refuses a file that exists and a
 * directory that the group or the others can write to. ⚠️ Prints the path and the version, never a key.
 */
export async function mint(path: string, io: Output, ops?: FileOps): Promise<void> {
  await assertPrivateDirectory(dirname(path))
  const ring = addMasterKeyVersion(NO_KEYS)
  await writeNewFile(path, serializeMasterKeyRing(ring), ops)
  io.out(`Created ${path}: master key version ${ring.current}, current.`)
}

/**
 * `master-key add-version`, step 1 of a rotation: a new random key, one version above the highest, current from now on.
 * The old versions stay in the file, so every secret still opens. The file is replaced atomically, mode 0600, under the
 * file's lock from the read to the rename.
 */
export async function addVersion(path: string, io: Output, ops?: FileOps): Promise<void> {
  await assertPrivateDirectory(dirname(path))
  await withFileLock(
    path,
    async () => {
      const next = addMasterKeyVersion(readMasterKeyRing(path))
      await replaceFile(path, serializeMasterKeyRing(next), ops)
      io.out(
        `Added master key version ${next.current} to ${path} and made it current. Versions in the file: ${versionsOf(next)}.`
      )
    },
    ops
  )
}

/** How many secrets are on each key version, as the commands print it. */
function describeCounts(counts: ReadonlyMap<number, number>): string {
  return counts.size === 0 ? 'none' : [...counts].map(([version, n]) => `${version}: ${n}`).join(', ')
}

/**
 * `master-key status`: what a rotation needs to know before its next step, read only: the versions of the file, the current
 * one, and how many secrets sit on each. ⚠️ Versions and counts, never a key or a secret id. A secret on a version the file
 * does not have cannot be opened with it, so that ends the run with an error.
 */
export async function status(db: Kysely<Database>, ring: MasterKeyRing, io: Output): Promise<void> {
  io.out(`Master key ring: current version ${ring.current}, versions ${versionsOf(ring)}.`)
  const counts = await countSecretsByKeyVersion(db)
  io.out(`Secrets by key version: ${describeCounts(counts)}.`)
  let pending = 0
  let lost = 0
  for (const [version, n] of counts) {
    if (version !== ring.current) pending += n
    if (!ring.keys.has(version)) lost += n
  }
  io.out(`Secrets not on the current version: ${pending}.`)
  if (lost > 0) {
    throw new Error(`${lost} secret(s) are on a key version this file does not have: they cannot be opened with it.`)
  }
}

/**
 * `master-key rewrap`, step 2: every secret that is not on the ring's current version gets its data key wrapped under it.
 * An `audit_event` records the run when it touched or refused at least one secret, even when the run then fails, so that
 * what was committed is on the trail. Counts only; a failure to re-wrap any secret ends the run with an error.
 */
export async function rewrap(db: Kysely<Database>, ring: MasterKeyRing, io: Output, batchSize?: number): Promise<void> {
  io.out(`Master key ring: current version ${ring.current}, versions ${versionsOf(ring)}.`)
  const progress: RewrapProgress = { rewrapped: 0, failed: 0 }
  try {
    await rewrapSecrets(db, ring, progress, batchSize)
  } finally {
    if (progress.rewrapped + progress.failed > 0) await recordRewrap(db, ring.current, progress)
  }
  io.out(`Re-wrapped ${progress.rewrapped} secret(s) to key version ${ring.current}.`)
  const counts = await countSecretsByKeyVersion(db)
  io.out(`Secrets by key version: ${describeCounts(counts)}.`)
  if (progress.failed > 0) {
    throw new Error(
      `${progress.failed} secret(s) could not be re-wrapped and were left as they are: a key version missing from this ring, or a row that does not decrypt.`
    )
  }
}

/**
 * `master-key retire <version>`, step 3: drops an old key version from the file once no secret uses it. Never the current
 * one, never a version the file does not have. `countOnVersion` answers how many secrets are on a version (it is only
 * called when the file allows the retirement, so a refusal needs no database), and any secret on it refuses the run:
 * without its key that secret is lost. The file is replaced atomically. Its lock is held from the read to the rename,
 * across the wait for the database, so that a version added in between is never written over.
 */
export async function retire(
  path: string,
  version: number,
  countOnVersion: (version: number) => Promise<number>,
  io: Output,
  ops?: FileOps
): Promise<void> {
  await assertPrivateDirectory(dirname(path))
  await withFileLock(
    path,
    async () => {
      const ring = readMasterKeyRing(path)
      if (version === ring.current) {
        throw new Error(`Key version ${version} is the current one and cannot be retired: add a newer version first.`)
      }
      if (!ring.keys.has(version)) throw new Error(`${path} has no master key version ${version}.`)

      const using = await countOnVersion(version)
      if (using > 0) {
        throw new Error(
          `${using} secret(s) still use key version ${version}: run master-key rewrap first. The file is unchanged.`
        )
      }

      const keys = new Map(ring.keys)
      keys.delete(version)
      const next = { current: ring.current, keys }
      await replaceFile(path, serializeMasterKeyRing(next), ops)
      io.out(`Retired master key version ${version} from ${path}. Versions left: ${versionsOf(next)}.`)
    },
    ops
  )
}
