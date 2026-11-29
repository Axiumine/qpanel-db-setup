import { findUp, loadEnvFile } from '../../src/env.mts'
import { borrowedEnvFile } from './borrowedEnv.mts'

let loaded = false

/**
 * Loads the two env files the way the workspace does and never overrides anything already exported:
 * `.env.shared` at the workspace root (direnv exports it in a shell; the tests need `DATABASE_URL_TEST`
 * from it) and this repo's own file (`DATABASE_MIGRATOR_URL_TEST`). Found by walking up from the working
 * directory, so it works from the repo root and from Stryker's sandbox below it. In CI there is no file
 * and the job exports the variables instead. Values are never printed.
 */
export function loadTestEnv(): void {
  if (loaded) return
  loaded = true
  for (const name of ['.env.shared', '.env']) {
    const borrowed = name === '.env' ? borrowedEnvFile(process.cwd()) : undefined
    const file = borrowed ?? findUp(name, process.cwd())
    if (file !== undefined) loadEnvFile(file)
  }
}

/** The value of a variable the integration tests cannot run without. Names the variable, never its value. */
export function requireEnv(name: string): string {
  loadTestEnv()
  const value = process.env[name]
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set: the integration tests need the qpanel_test database (see env.example).`)
  }
  return value
}
