import { type PathLike, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

/**
 * Loads one dotenv file into `env` the way the workspace layer does (`envrc`): a value that is already
 * set and not empty wins, and an empty value in the file never shadows anything. Returns the NAMES it set,
 * never a value, so a caller can report what it did without printing a secret. A missing file is not an
 * error: CI sets the variables directly and has no file at all.
 */
export function loadEnvFile(path: PathLike, env: NodeJS.ProcessEnv = process.env): string[] {
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const applied: string[] = []
  for (const [name, value] of Object.entries(parseEnv(content))) {
    if (value === '' || (env[name] ?? '') !== '') continue
    env[name] = value
    applied.push(name)
  }
  return applied
}
