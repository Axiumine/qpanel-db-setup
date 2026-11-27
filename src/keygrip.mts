import {
  type KeygripRecord,
  readKek,
  retireKeygrip,
  rotateKeygrip,
  seedKeygrip
} from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import { createKeyspace, type Keyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'

import type { KeygripInvocation } from './arguments.mts'
import { requireVariable } from './env.mts'
import type { Output } from './migrator.mts'
import { type OpenRedis, redisConfigFromEnv, type RedisConnection } from './redis.mts'

/**
 * `keygrip seed`, `rotate` and `retire <id>`: the cookie-signing keys of the refresh cookie, in the Redis namespace
 * `REDIS_KEY` names, wrapped under `KEYGRIP_KEK` (qpanel-common's `session/keygrip` does all of it). Every service
 * reads the record when it boots, so a rotation reaches them when they restart.
 *
 * ⚠️ Prints the namespace, the version and the fingerprint (twelve hex characters of the key ids) and never a key.
 * `secrets` receives every value that must not appear in a message, the moment it is read: the Redis password and the
 * KEK. A failure from Redis or from the library is printed by the caller with those blanked.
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
  const config = redisConfigFromEnv(env)
  secrets.push(config.password)

  io.out(`Target: Redis namespace ${keys.prefix}`)
  const redis = await openRedis(config)
  let record: KeygripRecord
  try {
    record = await change(invocation, redis, keys, kek)
  } finally {
    await redis.close()
  }
  io.out(`${done(invocation)}: version ${record.version}, fingerprint ${record.fp}.`)
  if (invocation.action !== 'seed') io.out('Restart every service so that it reads the new key set.')
}

/** What was done, for the report. A key id (`k1`) is a label and not key material. */
function done(invocation: KeygripInvocation): string {
  if (invocation.action === 'seed') return 'Seeded the key set'
  if (invocation.action === 'rotate') return 'Rotated the key set'
  return `Retired key ${invocation.id}`
}

function change(invocation: KeygripInvocation, redis: RedisConnection, keys: Keyspace, kek: Buffer): Promise<KeygripRecord> {
  if (invocation.action === 'seed') return seedKeygrip(redis, keys, kek)
  if (invocation.action === 'rotate') return rotateKeygrip(redis, keys, kek)
  return retireKeygrip(redis, keys, kek, invocation.id)
}
