import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CliContext, main } from '../../src/cli.mts'
import type { findUp, loadEnvFile } from '../../src/env.mts'
import type { readPasswordFrom } from '../../src/stdin.mts'

// src/bin.mts is run in this process, with what it wires together mocked: a child process would add nothing to the coverage,
// and the real env files of this checkout are never opened.
const mocks = vi.hoisted(() => ({
  main: vi.fn<typeof main>(),
  findUp: vi.fn<typeof findUp>(),
  loadEnvFile: vi.fn<typeof loadEnvFile>(),
  readPasswordFrom: vi.fn<typeof readPasswordFrom>()
}))

vi.mock('../../src/cli.mts', () => ({ main: mocks.main }))
vi.mock('../../src/env.mts', () => ({ findUp: mocks.findUp, loadEnvFile: mocks.loadEnvFile }))
vi.mock('../../src/stdin.mts', () => ({ readPasswordFrom: mocks.readPasswordFrom }))

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const OWN_ENV = new URL('../../.env', import.meta.url).href
const SHARED_ENV = '/workspace/.env.shared'

/** Runs the file from the top, as `node src/bin.mts` does. */
const runBin = async () => {
  vi.resetModules()
  await import('../../src/bin.mts')
}

const contextOfRun = async (): Promise<CliContext> => {
  await runBin()
  const call = mocks.main.mock.calls[0]
  if (call === undefined) throw new Error('main was not called')

  return call[1]
}

describe('bin', () => {
  const argv = process.argv
  const exitCode = process.exitCode
  let steps: string[] = []

  beforeEach(() => {
    vi.resetAllMocks()
    steps = []
    process.argv = ['node', 'bin.mts', 'status', '--test']
    mocks.findUp.mockReturnValue(SHARED_ENV)
    mocks.loadEnvFile.mockImplementation((path) => {
      steps.push(String(path))
      return []
    })
    mocks.main.mockImplementation(() => {
      steps.push('main')
      return Promise.resolve(3)
    })
  })

  afterEach(() => {
    process.argv = argv
    process.exitCode = exitCode
    vi.restoreAllMocks()
  })

  it("loads the workspace's shared env file, found from this repo up, then this repo's own, and only then runs", async () => {
    await runBin()

    expect(mocks.findUp).toHaveBeenCalledExactlyOnceWith('.env.shared', REPO)
    expect(steps).toEqual([SHARED_ENV, OWN_ENV, 'main'])
  })

  it("loads only this repo's env file where no directory above holds a shared one", async () => {
    mocks.findUp.mockReturnValue(undefined)

    await runBin()

    expect(steps).toEqual([OWN_ENV, 'main'])
  })

  it("hands main the command's arguments and the process's environment", async () => {
    const context = await contextOfRun()

    expect(mocks.main).toHaveBeenCalledExactlyOnceWith(['status', '--test'], context)
    expect(context.env).toBe(process.env)
  })

  it('leaves what main answers as the exit code', async () => {
    await runBin()

    expect(process.exitCode).toBe(3)
  })

  it("prints main's lines on standard output and its errors on standard error", async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const context = await contextOfRun()

    context.out('a line')

    expect(log).toHaveBeenCalledExactlyOnceWith('a line')
    expect(error).not.toHaveBeenCalled()

    context.err('a refusal')

    expect(error).toHaveBeenCalledExactlyOnceWith('a refusal')
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('reads a new password from standard input, and only when main asks for one', async () => {
    mocks.readPasswordFrom.mockResolvedValue('what the pipe held')
    const context = await contextOfRun()

    expect(mocks.readPasswordFrom).not.toHaveBeenCalled()
    await expect(context.readPassword?.()).resolves.toBe('what the pipe held')
    expect(mocks.readPasswordFrom).toHaveBeenCalledExactlyOnceWith(process.stdin)
  })
})
