import type { KeygripReadStore, KeygripWriteStore } from '@axiumine/qpanel-common/session/keygrip'
import { createCluster } from 'redis'

import { requireVariable } from './env.mts'

/** What the Keygrip commands need of Redis: the two commands the record is read and written with, and a way to let go. */
export interface RedisConnection extends KeygripReadStore, KeygripWriteStore {
  close(): Promise<void>
}

export interface RedisConfig {
  /** `redis://host:port` of the three root nodes of the cluster. */
  rootNodes: string[]
  username: string
  /** ⚠️ A secret: it goes to the client and to the redaction list, and nowhere else. */
  password: string
}

export type OpenRedis = (config: RedisConfig) => Promise<RedisConnection>

/**
 * What `admin reset-password` needs of Redis: the commands that end a session and clear a counter (qpanel-common's
 * `revokeAllSessions` and `clearRateLimit`), every one on a single key, and a way to let go.
 */
export interface AdminRedisConnection {
  hKeys(key: string): Promise<string[]>
  hGet(key: string, field: string): Promise<string | null | undefined>
  hDel(key: string, field: string): Promise<unknown>
  del(key: string): Promise<unknown>
  close(): Promise<void>
}

export type OpenAdminRedis = (config: RedisConfig) => Promise<AdminRedisConnection>

/**
 * The cluster the services talk to, described by the variables `@axiumine/koa-utils`' Redis client reads:
 * `REDIS_IS_CLUSTER=1`, the three root nodes `REDIS_DB1..3_HOST` / `_PORT`, `REDIS_USERNAME` and `REDIS_PASSWORD`. Throws
 * a message that names the variable and never quotes a value. qPanel's Redis is a cluster only, so anything but
 * `REDIS_IS_CLUSTER=1` is refused instead of falling back to one node.
 */
export function redisConfigFromEnv(env: NodeJS.ProcessEnv): RedisConfig {
  if (env.REDIS_IS_CLUSTER !== '1') throw new Error('REDIS_IS_CLUSTER is not 1: qPanel talks to a Redis cluster only.')
  const rootNodes = [1, 2, 3].map(
    (node) =>
      `redis://${requireVariable(env, `REDIS_DB${String(node)}_HOST`)}:${requireVariable(env, `REDIS_DB${String(node)}_PORT`)}`
  )
  return { rootNodes, username: requireVariable(env, 'REDIS_USERNAME'), password: requireVariable(env, 'REDIS_PASSWORD') }
}

/** Connects to the cluster and returns it as the Keygrip commands see it. Rejects when no root node answers. */
export const openRedisCluster: OpenRedis & OpenAdminRedis = async ({ rootNodes, username, password }) => {
  const cluster = createCluster({
    rootNodes: rootNodes.map((url) => ({ url })),
    defaults: { username, password }
  })
  await cluster.connect()
  return cluster
}
