import { randomUUID } from 'node:crypto'
import { open, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

/**
 * The permission bits of a master key file: its owner reads and writes it, and nobody else has any access.
 * `readMasterKeyRing` (qpanel-common) refuses a file with any group or other bit.
 */
export const MASTER_KEY_FILE_MODE = 0o600

/** The write bits of group and others. A directory that grants either lets someone else swap the file or put another beside it. */
const GROUP_AND_OTHER_WRITE = 0o022

/** What the writer needs of an open file. Node's `FileHandle` is one. */
export interface FileHandleLike {
  writeFile(data: string): Promise<void>
  sync(): Promise<void>
  close(): Promise<void>
}

/** The three file operations that change the disk, so that a test can make any of them fail. */
export interface FileOps {
  open(path: string, flags: string, mode: number): Promise<FileHandleLike>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
}

export const nodeFileOps: FileOps = { open, rename, unlink }

/**
 * Refuses a directory the group or the others can write to. A master key file in such a directory can be replaced
 * under the operator's feet, whatever the mode of the file itself, so neither `master-key mint` nor the rewrite of
 * a rotation writes there. Throws the error of `stat` when the directory does not exist.
 */
export async function assertPrivateDirectory(directory: string): Promise<void> {
  const stats = await stat(directory)
  if (!stats.isDirectory()) throw new Error(`${directory} is not a directory.`)
  if ((stats.mode & GROUP_AND_OTHER_WRITE) !== 0) {
    throw new Error(`The directory ${directory} is writable by its group or by others: refusing to write a master key there.`)
  }
}

/**
 * Creates `path` with `text`, mode 0600, and syncs it to the disk. It fails (`EEXIST`) when anything is already at
 * `path`, a dangling symbolic link included, and leaves that alone. A write that fails half-way removes the file it
 * created, so a retry is never blocked by a stub.
 *
 * ⚠️ `text` is key material: it is written and never returned, logged or put in an error.
 */
export async function writeNewFile(path: string, text: string, ops: FileOps = nodeFileOps): Promise<void> {
  const handle = await ops.open(path, 'wx', MASTER_KEY_FILE_MODE)
  try {
    try {
      await handle.writeFile(text)
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    await ops.unlink(path)
    throw error
  }
}

/**
 * Replaces the file at `path` with `text`, atomically: the new content is written to a temporary file in the same
 * directory (mode 0600, synced), then renamed over `path`. A reader sees the old file or the new one, whole, and a
 * crash leaves one of the two. Any failure removes the temporary file and leaves `path` as it was.
 *
 * The directory itself is not synced: the rename is atomic, and the worst a crash right after it can do is bring the
 * old file back, which the rotation procedure tolerates (it re-runs from where it stopped).
 */
export async function replaceFile(path: string, text: string, ops: FileOps = nodeFileOps): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  await writeNewFile(temporary, text, ops)
  try {
    await ops.rename(temporary, path)
  } catch (error) {
    await ops.unlink(temporary)
    throw error
  }
}

/**
 * Runs `change` with the lock of the master key file at `path` held: `<path>.lock`, empty, mode 0600, created exclusively.
 * `add-version` and `retire` both read the ring and later replace the file. Without the lock one of them can write over what
 * the other wrote, and a key that is gone takes every secret wrapped under it with it.
 *
 * The lock is removed on every way out of `change`. One that is already there is refused and never removed here: it belongs
 * to a command that is running, or to one that was killed, and only the operator can tell which.
 */
export async function withFileLock<T>(path: string, change: () => Promise<T>, ops: FileOps = nodeFileOps): Promise<T> {
  const lock = `${path}.lock`
  let handle: FileHandleLike
  try {
    handle = await ops.open(lock, 'wx', MASTER_KEY_FILE_MODE)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new Error(
      `The lock file ${lock} exists: another master-key add-version or retire is changing ${path}, or one was killed before it ` +
        'removed the lock. Delete the lock file only when no master-key command is running on this master key file, then run ' +
        'the command again. The master key file is unchanged.',
      { cause: error }
    )
  }
  try {
    await handle.close()
    return await change()
  } finally {
    await ops.unlink(lock)
  }
}
