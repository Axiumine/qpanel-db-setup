import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addMasterKeyVersion, serializeMasterKeyRing } from '@thedoctorweb_agency/qpanel-common/encryption/masterKeyRing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { main } from '../../src/cli.mts'

// What a driver might put in a message is out of the tests' hands (a refused connection says nothing of the URL), so the
// connection helpers are replaced by ones that DO quote the URL and the password. Every command that opens a database
// registers them as secrets before it connects, and this is the proof: the message that reaches `err` has neither.
interface FakeDatabase {
  url: string
  destroy: () => Promise<void>
}

const fake = (url: string): FakeDatabase => ({ url, destroy: () => Promise.resolve() })

vi.mock('@thedoctorweb_agency/qpanel-common/db/createDatabase', () => ({
  createDatabase: ({ connectionString }: { connectionString: string }) => fake(connectionString)
}))

vi.mock('../../src/database.mts', () => ({
  openDatabase: (url: string) => fake(url),
  assertMigratorRole: (db: FakeDatabase) => Promise.reject(new Error(`driver says: ${db.url} refused, password hunter2`)),
  assertAppRole: (db: FakeDatabase) => Promise.reject(new Error(`driver says: ${db.url} refused, password hunter2`))
}))

const URL_TEXT = 'postgresql://qpanel_test_role:hunter2@db.example:5432/qpanel_test'
const REDACTED = 'driver says: *** refused, password ***'

let dir: string
let path: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-cli-redaction-'))
  path = join(dir, 'key.json')
  const ring = addMasterKeyVersion(addMasterKeyVersion({ current: 0, keys: new Map() }))
  writeFileSync(path, serializeMasterKeyRing(ring), { mode: 0o600 })
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function run(argv: string[], env: NodeJS.ProcessEnv) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(argv, {
    env,
    out: (line) => {
      out.push(line)
    },
    err: (line) => {
      err.push(line)
    }
  })
  return { code, out, err }
}

describe('a message from the database layer', () => {
  it('has the migrator URL and its password blanked out', async () => {
    const result = await run(['status', '--test'], { DATABASE_MIGRATOR_URL_TEST: URL_TEXT })

    expect(result).toEqual({ code: 1, out: [], err: [REDACTED] })
  })

  it.each([
    ['rewrap', ['master-key', 'rewrap']],
    ['retire', ['master-key', 'retire', '1']]
  ])('has the app URL and its password blanked out, for %s', async (_label, command) => {
    const result = await run([...command, '--test', '--path', path], { DATABASE_URL_TEST: URL_TEXT })

    expect(result).toEqual({ code: 1, out: [], err: [REDACTED] })
  })
})
