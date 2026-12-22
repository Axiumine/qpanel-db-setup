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

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  assertPrivateDirectory,
  type FileHandleLike,
  type FileOps,
  MASTER_KEY_FILE_MODE,
  nodeFileOps,
  replaceFile,
  withFileLock,
  writeNewFile
} from '../../src/masterKeyFile.mts'

let root: string
let dir: string
let counter = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'qpanel-keyfile-'))
})

beforeEach(() => {
  counter += 1
  dir = join(root, `case-${String(counter)}`)
  mkdirSync(dir, { mode: 0o700 })
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const mode = (path: string): number => statSync(path).mode & 0o777

/** The real file operations, with a record of every call and, where a test says so, one operation that fails. */
function spyOps(fail: { writeFile?: Error; sync?: Error; rename?: Error } = {}) {
  const calls: string[] = []
  const opened: { path: string; flags: string; mode: number }[] = []
  const renamed: { from: string; to: string }[] = []
  const unlinked: string[] = []
  let onRename: (() => void) | undefined

  const ops: FileOps = {
    open: async (path, flags, fileMode) => {
      opened.push({ path, flags, mode: fileMode })
      const handle = await nodeFileOps.open(path, flags, fileMode)
      const spy: FileHandleLike = {
        writeFile: async (data) => {
          calls.push('writeFile')
          if (fail.writeFile !== undefined) throw fail.writeFile
          await handle.writeFile(data)
        },
        sync: async () => {
          calls.push('sync')
          if (fail.sync !== undefined) throw fail.sync
          await handle.sync()
        },
        close: async () => {
          calls.push('close')
          await handle.close()
        }
      }
      return spy
    },
    rename: async (from, to) => {
      renamed.push({ from, to })
      onRename?.()
      if (fail.rename !== undefined) throw fail.rename
      await nodeFileOps.rename(from, to)
    },
    unlink: async (path) => {
      unlinked.push(path)
      await nodeFileOps.unlink(path)
    }
  }

  return {
    ops,
    calls,
    opened,
    renamed,
    unlinked,
    beforeRename: (hook: () => void) => {
      onRename = hook
    }
  }
}

describe('assertPrivateDirectory', () => {
  it.each([0o700, 0o755, 0o750, 0o705])(
    'accepts a directory of mode %o, which nobody but its owner can write to',
    async (dirMode) => {
      chmodSync(dir, dirMode)

      await expect(assertPrivateDirectory(dir)).resolves.toBeUndefined()
    }
  )

  it.each([0o770, 0o720, 0o707, 0o702, 0o777, 0o1777])(
    'refuses a directory of mode %o, which the group or the others can write to',
    async (dirMode) => {
      chmodSync(dir, dirMode)

      await expect(assertPrivateDirectory(dir)).rejects.toThrow(
        new Error(`The directory ${dir} is writable by its group or by others: refusing to write a master key there.`)
      )
    }
  )

  it('refuses a path that is not a directory', async () => {
    const file = join(dir, 'plain')
    writeFileSync(file, '')

    await expect(assertPrivateDirectory(file)).rejects.toThrow(new Error(`${file} is not a directory.`))
  })

  it('fails with the error of stat for a directory that does not exist', async () => {
    await expect(assertPrivateDirectory(join(dir, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('writeNewFile', () => {
  it('creates the file with the text, for its owner alone', async () => {
    const path = join(dir, 'key.json')

    await writeNewFile(path, 'the text\n')

    expect(readFileSync(path, 'utf8')).toBe('the text\n')
    expect(mode(path)).toBe(0o600)
    expect(MASTER_KEY_FILE_MODE).toBe(0o600)
  })

  it('opens the file for exclusive creation with mode 0600, writes, syncs and closes, in that order', async () => {
    const path = join(dir, 'key.json')
    const spy = spyOps()

    await writeNewFile(path, 'text', spy.ops)

    expect(spy.opened).toEqual([{ path, flags: 'wx', mode: 0o600 }])
    expect(spy.calls).toEqual(['writeFile', 'sync', 'close'])
    expect(spy.unlinked).toEqual([])
  })

  it('refuses a file that exists and leaves it as it is', async () => {
    const path = join(dir, 'key.json')
    writeFileSync(path, 'precious', { mode: 0o600 })

    await expect(writeNewFile(path, 'other')).rejects.toMatchObject({ code: 'EEXIST' })

    expect(readFileSync(path, 'utf8')).toBe('precious')
  })

  it('refuses a dangling symbolic link and does not create what it points at', async () => {
    const path = join(dir, 'key.json')
    const target = join(dir, 'target.json')
    symlinkSync(target, path)

    await expect(writeNewFile(path, 'other')).rejects.toMatchObject({ code: 'EEXIST' })

    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('removes the file it created, and closes it, when the write fails', async () => {
    const path = join(dir, 'key.json')
    const spy = spyOps({ writeFile: new Error('disk full') })

    await expect(writeNewFile(path, 'text', spy.ops)).rejects.toThrow('disk full')

    expect(readdirSync(dir)).toEqual([])
    expect(spy.calls).toEqual(['writeFile', 'close'])
    expect(spy.unlinked).toEqual([path])
  })

  it('removes the file it created, and closes it, when the sync fails', async () => {
    const path = join(dir, 'key.json')
    const spy = spyOps({ sync: new Error('io error') })

    await expect(writeNewFile(path, 'text', spy.ops)).rejects.toThrow('io error')

    expect(readdirSync(dir)).toEqual([])
    expect(spy.calls).toEqual(['writeFile', 'sync', 'close'])
    expect(spy.unlinked).toEqual([path])
  })

  it('does not touch a file it did not create when the open itself fails', async () => {
    const path = join(dir, 'key.json')
    writeFileSync(path, 'precious', { mode: 0o600 })
    const spy = spyOps()

    await expect(writeNewFile(path, 'other', spy.ops)).rejects.toMatchObject({ code: 'EEXIST' })

    expect(spy.unlinked).toEqual([])
    expect(spy.calls).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('precious')
  })
})

describe('replaceFile', () => {
  const original = (): string => {
    const path = join(dir, 'key.json')
    writeFileSync(path, 'old', { mode: 0o600 })
    return path
  }

  it('replaces the content, keeps the mode at 0600 and leaves nothing else in the directory', async () => {
    const path = original()

    await replaceFile(path, 'new')

    expect(readFileSync(path, 'utf8')).toBe('new')
    expect(mode(path)).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['key.json'])
  })

  it('writes a hidden temporary file beside the target, then renames it over the target, and the target is whole until then', async () => {
    const path = original()
    const spy = spyOps()
    const seen: { temporary: string; target: string }[] = []
    spy.beforeRename(() => {
      const [temporary] = readdirSync(dir).filter((name) => name !== 'key.json')
      seen.push({ temporary: readFileSync(join(dir, temporary ?? ''), 'utf8'), target: readFileSync(path, 'utf8') })
    })

    await replaceFile(path, 'new', spy.ops)

    const [{ path: temporaryPath, flags, mode: temporaryMode }] = spy.opened as [(typeof spy.opened)[number]]
    expect(temporaryPath).toMatch(
      new RegExp(`^${dir}/\\.key\\.json\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`)
    )
    expect({ flags, temporaryMode }).toEqual({ flags: 'wx', temporaryMode: 0o600 })
    expect(spy.calls).toEqual(['writeFile', 'sync', 'close'])
    expect(spy.renamed).toEqual([{ from: temporaryPath, to: path }])
    expect(seen).toEqual([{ temporary: 'new', target: 'old' }])
  })

  it('leaves the target as it was, and no temporary file, when the temporary file cannot be written', async () => {
    const path = original()
    const spy = spyOps({ writeFile: new Error('disk full') })

    await expect(replaceFile(path, 'new', spy.ops)).rejects.toThrow('disk full')

    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['key.json'])
    expect(spy.renamed).toEqual([])
  })

  it('leaves the target as it was, and removes the temporary file, when the rename fails', async () => {
    const path = original()
    const spy = spyOps({ rename: new Error('cross-device') })

    await expect(replaceFile(path, 'new', spy.ops)).rejects.toThrow('cross-device')

    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['key.json'])
    expect(spy.unlinked).toEqual([spy.renamed[0]?.from])
  })

  it('works on a path relative to the working directory', async () => {
    // Not process.chdir(): Stryker runs the tests in workers, which refuse it.
    const path = original()

    await replaceFile(relative(process.cwd(), path), 'new')

    expect(readFileSync(path, 'utf8')).toBe('new')
    expect(readdirSync(dir)).toEqual(['key.json'])
  })
})

describe('withFileLock', () => {
  it('opens <path>.lock exclusively with mode 0600, closes it, runs the change, then removes it', async () => {
    const path = join(dir, 'key.json')
    const spy = spyOps()

    const answer = await withFileLock(path, () => Promise.resolve(readdirSync(dir)), spy.ops)

    expect(answer).toEqual(['key.json.lock'])
    expect(spy.opened).toEqual([{ path: `${path}.lock`, flags: 'wx', mode: 0o600 }])
    expect(spy.calls).toEqual(['close'])
    expect(spy.unlinked).toEqual([`${path}.lock`])
    expect(readdirSync(dir)).toEqual([])
  })

  it('removes the lock when the change fails, and passes its error on', async () => {
    const failure = new Error('no')

    await expect(withFileLock(join(dir, 'key.json'), () => Promise.reject(failure))).rejects.toBe(failure)

    expect(readdirSync(dir)).toEqual([])
  })

  it('passes on any other error of the open as it is, without running the change or removing a file', async () => {
    const failure = Object.assign(new Error('denied'), { code: 'EACCES' })
    const spy = spyOps()
    let ran = false

    await expect(
      withFileLock(
        join(dir, 'key.json'),
        () => {
          ran = true
          return Promise.resolve()
        },
        { ...spy.ops, open: () => Promise.reject(failure) }
      )
    ).rejects.toBe(failure)

    expect(ran).toBe(false)
    expect(spy.unlinked).toEqual([])
  })
})
