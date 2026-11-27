import type { RedisConnection } from '../../src/redis.mts'

/** A hash store in memory with the two commands the record uses, and a note of whether it was let go. */
export class FakeRedis implements RedisConnection {
  readonly hashes = new Map<string, Record<string, string>>()
  closed = 0

  hGetAll(key: string): Promise<Record<string, string>> {
    return Promise.resolve({ ...this.hashes.get(key) })
  }

  hSet(key: string, value: Record<string, string>): Promise<number> {
    this.hashes.set(key, { ...this.hashes.get(key), ...value })
    return Promise.resolve(Object.keys(value).length)
  }

  close(): Promise<void> {
    this.closed += 1
    return Promise.resolve()
  }
}
