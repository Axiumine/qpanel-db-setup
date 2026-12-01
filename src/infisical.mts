// The secrets a command takes from the owner's Infisical (parent ADR-040). The client is qpanel-common's.
import {
  describeInfisicalLoad,
  type InfisicalFetch,
  loadInfisicalSecrets
} from '@thedoctorweb_agency/qpanel-common/config/infisical'

/**
 * What the commands read, and so what Infisical may give them. The `*_TEST` URLs are not here: a run against the test
 * database asks for the one it reads, and for nothing else.
 */
export const INFISICAL_NAMES: readonly string[] = [
  'DATABASE_MIGRATOR_URL',
  'DATABASE_URL',
  'KEYGRIP_KEK',
  'REDIS_IS_CLUSTER',
  'REDIS_DB1_HOST',
  'REDIS_DB1_PORT',
  'REDIS_DB2_HOST',
  'REDIS_DB2_PORT',
  'REDIS_DB3_HOST',
  'REDIS_DB3_PORT',
  'REDIS_USERNAME',
  'REDIS_PASSWORD',
  'REDIS_KEY'
]

/**
 * The folders read unless `INFISICAL_SECRET_PATHS` names others. The migrator's URL belongs in a project of its own, which
 * no service's identity can read, and whoever migrates names that folder.
 */
export const INFISICAL_SECRET_PATHS: readonly string[] = ['/shared']

/** The folders of a run against the test database: the ones this repository's gates read (parent ADR-041). */
export const INFISICAL_TEST_SECRET_PATHS: readonly string[] = ['/shared', '/qpanel-db-setup']

/** What one load asks for: the variables, and the folders read unless `INFISICAL_SECRET_PATHS` names others. */
export interface Wanted {
  readonly names: readonly string[]
  readonly secretPaths: readonly string[]
}

/**
 * Fills `env` from Infisical when the `INFISICAL_*` settings are there, and prints which names it set; without them it does
 * nothing. Rejects with qpanel-common's `InfisicalError`, whose message quotes no value.
 */
export async function loadFromInfisical(
  env: NodeJS.ProcessEnv,
  fetch: InfisicalFetch,
  print: (line: string) => void,
  wanted: Wanted
): Promise<void> {
  const load = await loadInfisicalSecrets(env, { ...wanted, fetch })

  if (load !== undefined) print(describeInfisicalLoad(load))
}
