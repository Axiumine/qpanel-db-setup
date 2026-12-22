import {
  type KeygripCasStore,
  type KeygripHolder,
  type KeygripKey,
  type KeygripRecord,
  listKeygripHolders,
  readKek,
  readKeygrip,
  retireKeygrip,
  rewrapKeygrip,
  rotateKeygrip,
  seedKeygrip,
  undoKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace, type KeyNames } from '@axiumine/qpanel-common/session/keyspace'

import type { KeygripInvocation } from './arguments.mts'
import { requireVariable } from './env.mts'
import type { Output } from './migrator.mts'
import { type OpenRedis, redisConfigFromEnv } from './redis.mts'

/** The variable `keygrip rewrap` takes the new KEK from, beside `KEYGRIP_KEK`, the one the record is wrapped under now. */
export const NEW_KEK_VARIABLE = 'KEYGRIP_KEK_NEW'

/** What a command does once Redis is open: it resolves to the lines to print. */
type Action = (redis: KeygripCasStore) => Promise<string[]>

/**
 * The `keygrip` commands: the cookie-signing keys of the refresh cookie, in the Redis namespace `REDIS_KEY` names,
 * wrapped under `KEYGRIP_KEK` (qpanel-common's `session/keygrip` does all of it, a change as a compare-and-set on the
 * version). `status` changes nothing. A service that watches the record takes a change in by itself.
 *
 * ⚠️ Prints the namespace, versions, fingerprints (twelve hex characters of the key ids), counts and the holders, and
 * never a key. `secrets` receives every value that must not appear in a message, the moment it is read: the Redis
 * password and the KEKs. A failure from Redis or from the library is printed by the caller with those blanked.
 */
export async function runKeygrip(
  invocation: KeygripInvocation,
  env: NodeJS.ProcessEnv,
  io: Output,
  openRedis: OpenRedis,
  secrets: string[]
): Promise<void> {
  const keys = createKeyspace(requireVariable(env, 'REDIS_KEY'))
  const kekValue = requireVariable(env, 'KEYGRIP_KEK')
  secrets.push(kekValue)
  const kek = readKek(kekValue)
  // Read before anything connects: a new KEK that is missing or unusable stops the run while nothing has changed.
  const action = actionOf(invocation, env, keys, kek, secrets)
  const config = redisConfigFromEnv(env)
  secrets.push(config.password)

  io.out(`Target: Redis namespace ${keys.prefix}`)
  const redis = await openRedis(config)
  let lines: string[]
  try {
    lines = await action(redis)
  } finally {
    await redis.close()
  }
  for (const line of lines) io.out(line)
}

const RELOAD = 'A service that watches the key set reloads it by itself: see "keygrip status", and restart one that does not.'

function actionOf(
  invocation: KeygripInvocation,
  env: NodeJS.ProcessEnv,
  keys: KeyNames,
  kek: Buffer,
  secrets: string[]
): Action {
  switch (invocation.action) {
    case 'seed':
      return async (redis) => [report('Seeded the key set', await seedKeygrip(redis, keys, kek))]
    case 'rotate':
      return async (redis) => [report('Rotated the key set', await rotateKeygrip(redis, keys, kek)), RELOAD]
    case 'retire':
      // A key id (`k1`) is a label and not key material.
      return async (redis) => [
        report(`Retired key ${invocation.id}`, await retireKeygrip(redis, keys, kek, invocation.id)),
        RELOAD
      ]
    case 'undo':
      return async (redis) => {
        const record = await undoKeygrip(redis, keys, kek)
        // An undo swaps the two newest signers, so the key that signed until now is the second one. Its id is a label.
        const [, demoted] = record.keys as [KeygripKey, KeygripKey]
        return [
          report('Brought the previous signing key back', record),
          `Key ${demoted.id} signs no more and still verifies: no session ends. Retire it once it must not.`,
          RELOAD
        ]
      }
    case 'rewrap': {
      const newKek = readNewKek(env, kek, secrets)
      return async (redis) => [
        report('Wrapped the key set under the new KEK', await rewrapKeygrip(redis, keys, kek, newKek)),
        `Now give every service the new value as KEYGRIP_KEK and restart it: a running one keeps its keys, and none starts with the old KEK.`
      ]
    }
    case 'status':
      return (redis) => statusOf(redis, keys, kek)
  }
}

/** The new KEK of `rewrap`, checked: 32 bytes of base64, and not the key the record is under now. */
function readNewKek(env: NodeJS.ProcessEnv, kek: Buffer, secrets: string[]): Buffer {
  const value = requireVariable(env, NEW_KEK_VARIABLE)
  secrets.push(value)
  let newKek: Buffer
  try {
    newKek = readKek(value)
  } catch {
    throw new Error(`${NEW_KEK_VARIABLE} is not base64 of 32 bytes.`)
  }
  if (newKek.equals(kek)) throw new Error(`${NEW_KEK_VARIABLE} is the same key as KEYGRIP_KEK: there is nothing to wrap again.`)
  return newKek
}

function report(done: string, record: KeygripRecord): string {
  return `${done}: version ${record.version}, fingerprint ${record.fp}.`
}

/** `keygrip status`: what is stored, and which version each watching service says it holds. */
async function statusOf(redis: KeygripCasStore, keys: KeyNames, kek: Buffer): Promise<string[]> {
  // Unwrapping proves that `KEYGRIP_KEK` is the key the record is under; the keys themselves are only counted.
  const record = await readKeygrip(redis, keys, kek)
  const holders = await listKeygripHolders(redis, keys)
  const current = holders.filter((holder) => holder.version === record.version).length
  return [
    `Key set: version ${record.version}, fingerprint ${record.fp}, ${record.keys.length} key(s).`,
    holders.length === 0
      ? 'Holders: none has reported a version lately.'
      : `Holders: ${current} of ${holders.length} on version ${record.version}.`,
    ...holders.map(describeHolder)
  ]
}

function describeHolder({ service, instance, version, seenAt }: KeygripHolder): string {
  return `  ${service} (instance ${instance}): version ${version}, seen ${seenAt}`
}
