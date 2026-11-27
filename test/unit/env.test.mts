import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { findUp, loadEnvFile, requireVariable } from '../../src/env.mts'
import { requireEnv } from '../support/env.mts'

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-env-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function envFile(name: string, content: string): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  return path
}

describe('loadEnvFile', () => {
  it('sets what is missing and returns the names it set, never the values', () => {
    const env: NodeJS.ProcessEnv = {}
    const names = loadEnvFile(envFile('plain', 'ALPHA=one\nBETA="two words"\n# a comment\n'), env)

    expect(names).toEqual(['ALPHA', 'BETA'])
    expect(env).toEqual({ ALPHA: 'one', BETA: 'two words' })
  })

  it('never overrides a value that is already set', () => {
    const env: NodeJS.ProcessEnv = { ALPHA: 'exported' }
    const names = loadEnvFile(envFile('keep', 'ALPHA=from-file\nBETA=two\n'), env)

    expect(names).toEqual(['BETA'])
    expect(env).toEqual({ ALPHA: 'exported', BETA: 'two' })
  })

  it('replaces an exported value that is empty', () => {
    const env: NodeJS.ProcessEnv = { ALPHA: '' }
    const names = loadEnvFile(envFile('empty-exported', 'ALPHA=from-file\n'), env)

    expect(names).toEqual(['ALPHA'])
    expect(env.ALPHA).toBe('from-file')
  })

  it('does not let an empty value in the file shadow a later file', () => {
    const env: NodeJS.ProcessEnv = {}
    loadEnvFile(envFile('first', 'ALPHA=\nBETA=\n'), env)
    expect(env).toEqual({})

    loadEnvFile(envFile('second', 'ALPHA=real\n'), env)
    expect(env).toEqual({ ALPHA: 'real' })
  })

  it('treats a missing file as nothing to load, because CI has no file', () => {
    const env: NodeJS.ProcessEnv = {}

    expect(loadEnvFile(join(dir, 'absent'), env)).toEqual([])
    expect(env).toEqual({})
  })

  it('fails on any other read error', () => {
    // A directory is not a file: reading it fails with EISDIR, which must not be mistaken for "no file".
    expect(() => loadEnvFile(dir, {})).toThrow(/EISDIR/)
  })

  it('writes to process.env when no env is given', () => {
    const name = 'QPANEL_DB_SETUP_TEST_ONLY'
    vi.stubEnv(name, undefined)

    expect(loadEnvFile(envFile('process', `${name}=set\n`))).toEqual([name])
    expect(process.env[name]).toBe('set')
  })
})

describe('findUp', () => {
  it('finds the nearest file at or above a directory', () => {
    const nested = join(dir, 'a', 'b')
    envFile('marker', '')

    expect(findUp('marker', dir)).toBe(join(dir, 'marker'))
    expect(findUp('marker', nested)).toBe(join(dir, 'marker'))
  })

  it('returns nothing when no directory up to the root holds the name', () => {
    expect(findUp('qpanel-no-such-file-anywhere', dir)).toBeUndefined()
  })
})

describe('requireEnv', () => {
  it('names the variable and never a value when it is missing', () => {
    expect(() => requireEnv('QPANEL_DB_SETUP_NEVER_SET')).toThrow(/QPANEL_DB_SETUP_NEVER_SET is not set/)
  })

  it('returns a variable that is set', () => {
    vi.stubEnv('QPANEL_DB_SETUP_SET', 'value')

    expect(requireEnv('QPANEL_DB_SETUP_SET')).toBe('value')
  })
})

describe('requireVariable', () => {
  it('is the value of a variable that is set', () => {
    expect(requireVariable({ ALPHA: 'one' }, 'ALPHA')).toBe('one')
  })

  it('names a variable that is missing or empty, in the same words every time, and never quotes a value', () => {
    const message = "BETA is not set. Put it in this repo's env file (template: env.example) or export it, then run again."

    expect(() => requireVariable({ ALPHA: 'one' }, 'BETA')).toThrow(new Error(message))
    expect(() => requireVariable({ BETA: '' }, 'BETA')).toThrow(new Error(message))
  })
})
