import type { RedisConnection } from '../../src/redis.mts'

/** A store in memory with the commands the record uses, and a note of whether it was let go. */
export class FakeRedis implements RedisConnection {
  readonly hashes = new Map<string, Record<string, string>>()
  readonly strings = new Map<string, string>()
  closed = 0

  hGetAll(key: string): Promise<Record<string, string>> {
    return Promise.resolve({ ...this.hashes.get(key) })
  }

  hSet(key: string, value: Record<string, string>): Promise<number> {
    this.hashes.set(key, { ...this.hashes.get(key), ...value })
    return Promise.resolve(Object.keys(value).length)
  }

  /** `SET NX`, the only form the record's claim uses: `null` when the key is taken. */
  set(key: string, value: string): Promise<'OK' | null> {
    if (this.strings.has(key)) return Promise.resolve(null)
    this.strings.set(key, value)
    return Promise.resolve('OK')
  }

  del(key: string): Promise<number> {
    return Promise.resolve(this.strings.delete(key) ? 1 : 0)
  }

  close(): Promise<void> {
    this.closed += 1
    return Promise.resolve()
  }
}
