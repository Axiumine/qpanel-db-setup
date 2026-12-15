import type { AdminRedisConnection } from '../../src/redis.mts'

/**
 * The commands `admin reset-password` issues, over a map of hashes and a map of counters, every one on a single key, and a log of
 * them. A command listed in `failing` rejects, to prove what a reset does when Redis fails after the commit.
 */
export class FakeAdminRedis implements AdminRedisConnection {
  readonly hashes = new Map<string, Map<string, string>>()
  readonly counters = new Map<string, string>()
  readonly commands: string[] = []
  closed = 0
  /** Runs before the first command: what the database holds at that moment is what the reset had committed by then. */
  beforeFirstCommand: (() => Promise<void>) | undefined
  failing = new Set<string>()

  private async enter(command: string, key: string): Promise<void> {
    const hook = this.beforeFirstCommand
    this.beforeFirstCommand = undefined
    if (hook !== undefined) await hook()
    this.commands.push(`${command} ${key}`)
    if (this.failing.has(command))
      throw new Error(`${command} failed: redis://user:xx-redis-password-that-must-stay-secret@db1.test`)
  }

  async hKeys(key: string): Promise<string[]> {
    await this.enter('hKeys', key)
    return [...(this.hashes.get(key)?.keys() ?? [])]
  }

  async hGet(key: string, field: string): Promise<string | undefined> {
    await this.enter('hGet', key)
    return this.hashes.get(key)?.get(field)
  }

  async hDel(key: string, field: string): Promise<number> {
    await this.enter('hDel', key)
    const hash = this.hashes.get(key)
    const had = hash?.delete(field) ?? false
    if (hash?.size === 0) this.hashes.delete(key)
    return had ? 1 : 0
  }

  async del(key: string): Promise<number> {
    await this.enter('del', key)
    const had = this.hashes.delete(key) || this.counters.delete(key)
    return had ? 1 : 0
  }

  close(): Promise<void> {
    this.closed += 1
    return Promise.resolve()
  }
}
