import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import {
  MasterKeyError,
  type MasterKeyRing,
  readMasterKeyRing,
  serializeMasterKeyRing
} from '@axiumine/qpanel-common/encryption/masterKeyRing'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { addVersion, mint, retire } from '../../src/masterKey.mts'
import { type FileOps, nodeFileOps } from '../../src/masterKeyFile.mts'

let root: string
let dir: string
let counter = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'qpanel-masterkey-'))
})

beforeEach(() => {
  counter += 1
  dir = join(root, `case-${String(counter)}`)
  mkdirSync(dir, { mode: 0o700 })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A ring whose key of version `v` is 32 bytes of `v`: a test never needs, and never uses, a real key. */
function ringOf(versions: number[], current: number): MasterKeyRing {
  return { current, keys: new Map(versions.map((version) => [version, Buffer.alloc(32, version)])) }
}

function ringFile(ring: MasterKeyRing, name = 'key.json'): string {
  const path = join(dir, name)
  writeFileSync(path, serializeMasterKeyRing(ring), { mode: 0o600 })
  return path
}

function lines(): { out: string[]; io: { out: (line: string) => void } } {
  const out: string[] = []
  return {
    out,
    io: {
      out: (line) => {
        out.push(line)
      }
    }
  }
}

const mode = (path: string): number => statSync(path).mode & 0o777

/** The `readMasterKeyRing` view of a file, as plain numbers and base64 so that `toEqual` reads it. */
function describeFile(path: string): { current: number; keys: Record<string, string> } {
  const ring = readMasterKeyRing(path)
  return {
    current: ring.current,
    keys: Object.fromEntries([...ring.keys].map(([version, key]) => [String(version), key.toString('base64')]))
  }
}

const keyOf = (version: number): string => Buffer.alloc(32, version).toString('base64')

describe('mint', () => {
  it('creates a master key file with one random key, version 1, current, for its owner alone', async () => {
    const path = join(dir, 'key.json')
    const { out, io } = lines()

    await mint(path, io)

    const ring = readMasterKeyRing(path)
    expect(ring.current).toBe(1)
    expect([...ring.keys.keys()]).toEqual([1])
    expect(ring.keys.get(1)?.length).toBe(32)
    expect(mode(path)).toBe(0o600)
    expect(out).toEqual([`Created ${path}: master key version 1, current.`])
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('prints no key material', async () => {
    const path = join(dir, 'key.json')
    const { out, io } = lines()

    await mint(path, io)

    const key = readMasterKeyRing(path).keys.get(1)
    expect(out.join('\n')).not.toContain((key ?? Buffer.alloc(0)).toString('base64'))
    expect(out.join('\n')).not.toContain((key ?? Buffer.alloc(0)).toString('hex'))
  })

  it('mints a different key every time', async () => {
    const first = join(dir, 'first.json')
    const second = join(dir, 'second.json')

    await mint(first, lines().io)
    await mint(second, lines().io)

    expect(readMasterKeyRing(first).keys.get(1)).not.toEqual(readMasterKeyRing(second).keys.get(1))
  })

  it('refuses to overwrite a file, whatever it holds, and says nothing', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    const { out, io } = lines()

    await expect(mint(path, io)).rejects.toMatchObject({ code: 'EEXIST' })

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(out).toEqual([])
  })

  it('refuses to follow a symbolic link, even a dangling one, and creates nothing', async () => {
    const path = join(dir, 'key.json')
    symlinkSync(join(dir, 'elsewhere.json'), path)

    await expect(mint(path, lines().io)).rejects.toMatchObject({ code: 'EEXIST' })

    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it.each([0o770, 0o707, 0o777])(
    'refuses a directory of mode %o, which the group or the others can write to, and writes nothing',
    async (dirMode) => {
      chmodSync(dir, dirMode)
      const path = join(dir, 'key.json')
      const { out, io } = lines()

      await expect(mint(path, io)).rejects.toThrow(
        new Error(`The directory ${dir} is writable by its group or by others: refusing to write a master key there.`)
      )

      expect(readdirSync(dir)).toEqual([])
      expect(out).toEqual([])
    }
  )

  it('fails when the directory does not exist', async () => {
    await expect(mint(join(dir, 'missing', 'key.json'), lines().io)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('checks the directory of a path relative to the working directory', async () => {
    // Not process.chdir(): Stryker runs the tests in workers, which refuse it.
    await mint(relative(process.cwd(), join(dir, 'key.json')), lines().io)

    expect(readMasterKeyRing(join(dir, 'key.json')).current).toBe(1)
  })
})

describe('addVersion', () => {
  it('adds a random key one version above the highest, makes it current and keeps every older key as it was', async () => {
    const path = ringFile(ringOf([1], 1))
    const { out, io } = lines()

    await addVersion(path, io)

    const written = describeFile(path)
    expect(written.current).toBe(2)
    expect(Object.keys(written.keys)).toEqual(['1', '2'])
    expect(written.keys['1']).toBe(keyOf(1))
    expect(written.keys['2']).not.toBe(keyOf(1))
    expect(Buffer.from(written.keys['2'] ?? '', 'base64').length).toBe(32)
    expect(out).toEqual([`Added master key version 2 to ${path} and made it current. Versions in the file: 1, 2.`])
  })

  it('goes one above the highest version of the file, not above the current one', async () => {
    const path = ringFile(ringOf([1, 3], 1))
    const { out, io } = lines()

    await addVersion(path, io)

    expect(readMasterKeyRing(path).current).toBe(4)
    expect([...readMasterKeyRing(path).keys.keys()]).toEqual([1, 3, 4])
    expect(out).toEqual([`Added master key version 4 to ${path} and made it current. Versions in the file: 1, 3, 4.`])
  })

  it('can be repeated, and the file stays at mode 0600 with nothing else beside it', async () => {
    const path = ringFile(ringOf([1], 1))

    await addVersion(path, lines().io)
    await addVersion(path, lines().io)

    expect(readMasterKeyRing(path).current).toBe(3)
    expect(describeFile(path).keys['1']).toBe(keyOf(1))
    expect(mode(path)).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('prints no key material', async () => {
    const path = ringFile(ringOf([1], 1))
    const { out, io } = lines()

    await addVersion(path, io)

    const added = describeFile(path).keys['2'] ?? ''
    expect(out.join('\n')).not.toContain(added)
    expect(out.join('\n')).not.toContain(Buffer.from(added, 'base64').toString('hex'))
    expect(out.join('\n')).not.toContain(keyOf(1))
  })

  it('refuses a file that is not there', async () => {
    await expect(addVersion(join(dir, 'missing.json'), lines().io)).rejects.toThrow(
      new MasterKeyError('Master key file cannot be read')
    )
  })

  it('refuses a file that grants any permission to group or others, and leaves it as it is', async () => {
    const path = ringFile(ringOf([1], 1))
    chmodSync(path, 0o640)
    const before = readFileSync(path, 'utf8')

    await expect(addVersion(path, lines().io)).rejects.toThrow(
      new MasterKeyError('Master key file must not grant any permission to group or others (chmod 600)')
    )

    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('refuses a symbolic link and writes nothing through it', async () => {
    const target = ringFile(ringOf([1], 1), 'target.json')
    const link = join(dir, 'link.json')
    symlinkSync(target, link)
    const before = readFileSync(target, 'utf8')

    await expect(addVersion(link, lines().io)).rejects.toThrow(new MasterKeyError('Master key file must not be a symbolic link'))

    expect(readFileSync(target, 'utf8')).toBe(before)
  })

  it('refuses a file that is not a master key ring, without quoting a byte of it', async () => {
    const path = join(dir, 'key.json')
    writeFileSync(path, '{"current": 1, "keys": {"1": "c2VjcmV0LWtleS1tYXRlcmlhbA==" ', { mode: 0o600 })

    await expect(addVersion(path, lines().io)).rejects.toThrow(new MasterKeyError('Master key ring is not valid JSON'))
  })

  it('refuses a directory that the group or the others can write to, and leaves the file as it is', async () => {
    const path = ringFile(ringOf([1], 1))
    const before = readFileSync(path, 'utf8')
    chmodSync(dir, 0o770)

    await expect(addVersion(path, lines().io)).rejects.toThrow(
      new Error(`The directory ${dir} is writable by its group or by others: refusing to write a master key there.`)
    )

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('leaves the file as it was, whole and usable, when the rename fails', async () => {
    const path = ringFile(ringOf([1], 1))
    const before = readFileSync(path, 'utf8')
    const failing: FileOps = { ...nodeFileOps, rename: () => Promise.reject(new Error('cross-device')) }
    const { out, io } = lines()

    await expect(addVersion(path, io, failing)).rejects.toThrow('cross-device')

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['key.json'])
    expect(out).toEqual([])
  })
})

describe('retire', () => {
  /** A counter that answers from a table and remembers what it was asked. */
  function counter_(table: Record<number, number>) {
    const asked: number[] = []
    return {
      asked,
      count: (version: number): Promise<number> => {
        asked.push(version)
        return Promise.resolve(table[version] ?? 0)
      }
    }
  }

  it('drops a version no secret uses and keeps the others, and the current one, as they were', async () => {
    const path = ringFile(ringOf([1, 2, 3], 3))
    const { asked, count } = counter_({})
    const { out, io } = lines()

    await retire(path, 1, count, io)

    expect(describeFile(path)).toEqual({ current: 3, keys: { '2': keyOf(2), '3': keyOf(3) } })
    expect(asked).toEqual([1])
    expect(out).toEqual([`Retired master key version 1 from ${path}. Versions left: 2, 3.`])
    expect(mode(path)).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('can drop a version in the middle', async () => {
    const path = ringFile(ringOf([1, 2, 3], 3))
    const { out, io } = lines()

    await retire(path, 2, counter_({}).count, io)

    expect(describeFile(path)).toEqual({ current: 3, keys: { '1': keyOf(1), '3': keyOf(3) } })
    expect(out).toEqual([`Retired master key version 2 from ${path}. Versions left: 1, 3.`])
  })

  it('can drop a version above the current one', async () => {
    const path = ringFile(ringOf([1, 2], 1))

    await retire(path, 2, counter_({}).count, lines().io)

    expect(describeFile(path)).toEqual({ current: 1, keys: { '1': keyOf(1) } })
  })

  it.each([1, 2, 40])(
    'refuses while %i secret(s) still use the version, counts them in the message, and leaves the file as it is',
    async (using) => {
      const path = ringFile(ringOf([1, 2], 2))
      const before = readFileSync(path, 'utf8')
      const { out, io } = lines()

      await expect(retire(path, 1, counter_({ 1: using }).count, io)).rejects.toThrow(
        new Error(`${using} secret(s) still use key version 1: run master-key rewrap first. The file is unchanged.`)
      )

      expect(readFileSync(path, 'utf8')).toBe(before)
      expect(readdirSync(dir)).toEqual(['key.json'])
      expect(out).toEqual([])
    }
  )

  it('never retires the current version, and does not ask the database', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    const { asked, count } = counter_({})

    await expect(retire(path, 2, count, lines().io)).rejects.toThrow(
      new Error('Key version 2 is the current one and cannot be retired: add a newer version first.')
    )

    expect(asked).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('refuses a version the file does not have, and does not ask the database', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    const { asked, count } = counter_({})

    await expect(retire(path, 7, count, lines().io)).rejects.toThrow(new Error(`${path} has no master key version 7.`))

    expect(asked).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('refuses a file it cannot read, and does not ask the database', async () => {
    const { asked, count } = counter_({})

    await expect(retire(join(dir, 'missing.json'), 1, count, lines().io)).rejects.toThrow(
      new MasterKeyError('Master key file cannot be read')
    )

    expect(asked).toEqual([])
  })

  it('refuses a directory that the group or the others can write to, before it asks the database', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    chmodSync(dir, 0o707)
    const { asked, count } = counter_({})

    await expect(retire(path, 1, count, lines().io)).rejects.toThrow(
      new Error(`The directory ${dir} is writable by its group or by others: refusing to write a master key there.`)
    )

    expect(asked).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('leaves the file as it was when the count fails', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')

    await expect(retire(path, 1, () => Promise.reject(new Error('database is down')), lines().io)).rejects.toThrow(
      'database is down'
    )

    expect(readFileSync(path, 'utf8')).toBe(before)
  })

  it('leaves the file as it was, whole and usable, when the rename fails', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    const failing: FileOps = { ...nodeFileOps, rename: () => Promise.reject(new Error('cross-device')) }
    const { out, io } = lines()

    await expect(retire(path, 1, counter_({}).count, io, failing)).rejects.toThrow('cross-device')

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readdirSync(dir)).toEqual(['key.json'])
    expect(out).toEqual([])
  })
})

describe('the lock that add-version and retire hold on the master key file', () => {
  const locked = (path: string): string =>
    `The lock file ${path}.lock exists: another master-key add-version or retire is changing ${path}, or one was killed ` +
    'before it removed the lock. Delete the lock file only when no master-key command is running on this master key file, ' +
    'then run the command again. The master key file is unchanged.'
  const caught = (run: Promise<void>): Promise<unknown> =>
    run.then(
      () => 'it ran',
      (error: unknown) => error
    )

  it('keeps add-version out from the moment retire reads the ring until it has written it', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    let during: unknown

    await retire(
      path,
      1,
      async () => {
        during = await caught(addVersion(path, lines().io))
        return 0
      },
      lines().io
    )

    expect(during).toMatchObject({ message: locked(path) })
    expect(describeFile(path)).toEqual({ current: 2, keys: { '2': keyOf(2) } })
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('keeps a second add-version out until the first has written its key', async () => {
    const path = ringFile(ringOf([1], 1))
    const second = lines()
    let during: unknown
    const ops: FileOps = {
      ...nodeFileOps,
      rename: async (from, to) => {
        during = await caught(addVersion(path, second.io))
        await nodeFileOps.rename(from, to)
      }
    }

    await addVersion(path, lines().io, ops)

    expect(during).toMatchObject({ message: locked(path) })
    expect(second.out).toEqual([])
    expect(Object.keys(describeFile(path).keys)).toEqual(['1', '2'])
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('is an empty file beside the ring, for its owner alone, while retire waits for the database', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    let seen: unknown

    await retire(
      path,
      1,
      () => {
        seen = { mode: mode(`${path}.lock`), text: readFileSync(`${path}.lock`, 'utf8') }
        return Promise.resolve(0)
      },
      lines().io
    )

    expect(seen).toEqual({ mode: 0o600, text: '' })
  })

  it.each([
    ['add-version', (path: string) => addVersion(path, lines().io)],
    ['retire', (path: string) => retire(path, 1, () => Promise.reject(new Error('the database was asked')), lines().io)]
  ])('%s refuses a lock that is already there, names it, and leaves it and the ring as they are', async (_name, command) => {
    const path = ringFile(ringOf([1, 2], 2))
    const before = readFileSync(path, 'utf8')
    writeFileSync(`${path}.lock`, 'left by a killed command', { mode: 0o600 })

    await expect(command(path)).rejects.toMatchObject({ message: locked(path), cause: { code: 'EEXIST' } })

    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(readFileSync(`${path}.lock`, 'utf8')).toBe('left by a killed command')
    expect(readdirSync(dir).sort()).toEqual(['key.json', 'key.json.lock'])
  })

  // The other command runs whole while this one is about to take the lock: a ring read before that would write over it.
  it.each([
    ['add-version', (path: string, ops: FileOps) => addVersion(path, lines().io, ops), [1], [1, 2], ['1', '2', '3']],
    [
      'retire',
      (path: string, ops: FileOps) => retire(path, 1, () => Promise.resolve(0), lines().io, ops),
      [1, 2],
      [1, 2, 3],
      ['2', '3']
    ]
  ])('%s reads the ring under its lock, not before', async (_name, command, held, changed, left) => {
    const path = ringFile(ringOf(held, held.length))
    const ops: FileOps = {
      ...nodeFileOps,
      open: (file, flags, fileMode) => {
        if (file === `${path}.lock`) ringFile(ringOf(changed, changed.length))
        return nodeFileOps.open(file, flags, fileMode)
      }
    }

    await command(path, ops)

    const { keys } = describeFile(path)
    expect(Object.keys(keys)).toEqual(left)
    expect(keys[String(changed.length)]).toBe(keyOf(changed.length))
  })

  it('is released by every refusal and failure, so that the next command runs', async () => {
    const path = ringFile(ringOf([1, 2], 2))
    const nothing = (): Promise<number> => Promise.resolve(0)

    await expect(retire(path, 2, nothing, lines().io)).rejects.toThrow('cannot be retired')
    await expect(retire(path, 9, nothing, lines().io)).rejects.toThrow('has no master key version 9')
    await expect(retire(path, 1, () => Promise.reject(new Error('database is down')), lines().io)).rejects.toThrow(
      'database is down'
    )
    chmodSync(path, 0o640)
    await expect(addVersion(path, lines().io)).rejects.toThrow('chmod 600')
    chmodSync(path, 0o600)

    expect(readdirSync(dir)).toEqual(['key.json'])
    await addVersion(path, lines().io)
    expect(readMasterKeyRing(path).current).toBe(3)
  })
})
