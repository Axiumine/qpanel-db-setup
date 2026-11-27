import { requireVariable } from './env.mts'

export interface Target {
  /** Which database the run touches, for messages. */
  label: 'main' | 'test'
  /** The name of the variable the URL came from, for messages. The URL itself is never printed. */
  key: string
  url: string
}

function resolve(test: boolean, env: NodeJS.ProcessEnv, mainKey: string): Target {
  const key = test ? `${mainKey}_TEST` : mainKey
  return { label: test ? 'test' : 'main', key, url: requireVariable(env, key) }
}

/**
 * The database a migration run targets: `DATABASE_MIGRATOR_URL` normally, `DATABASE_MIGRATOR_URL_TEST` for the
 * test database. Both hold the URL of a `qpanel_<env>_migrator` role. Throws a message that names the variable
 * and never quotes its value.
 */
export function resolveTarget(test: boolean, env: NodeJS.ProcessEnv): Target {
  return resolve(test, env, 'DATABASE_MIGRATOR_URL')
}

/**
 * The database a master-key run targets: `DATABASE_URL` normally, `DATABASE_URL_TEST` for the test database. Both
 * hold the URL of a `qpanel_<env>_app` role, the one the services use (it has data access and no DDL): the
 * master-key commands change rows and never the schema, so they have no use for the migrator. The same rules as
 * `resolveTarget` otherwise.
 */
export function resolveAppTarget(test: boolean, env: NodeJS.ProcessEnv): Target {
  return resolve(test, env, 'DATABASE_URL')
}
