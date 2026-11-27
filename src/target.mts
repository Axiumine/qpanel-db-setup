export interface Target {
  /** Which database the run touches, for messages. */
  label: 'main' | 'test'
  /** The name of the variable the URL came from, for messages. The URL itself is never printed. */
  key: string
  url: string
}

/**
 * The database a run targets: `DATABASE_MIGRATOR_URL` normally, `DATABASE_MIGRATOR_URL_TEST` for the test
 * database. Both hold the URL of a `qpanel_<env>_migrator` role. Throws a message that names the variable
 * and never quotes its value.
 */
export function resolveTarget(test: boolean, env: NodeJS.ProcessEnv): Target {
  const key = test ? 'DATABASE_MIGRATOR_URL_TEST' : 'DATABASE_MIGRATOR_URL'
  const url = env[key]
  if (url === undefined || url === '') {
    throw new Error(`${key} is not set. Put it in this repo's env file (template: env.example) or export it, then run again.`)
  }
  return { label: test ? 'test' : 'main', key, url }
}
