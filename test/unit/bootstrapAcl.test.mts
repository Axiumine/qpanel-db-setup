import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// redis/bootstrap-acl.sh against a redis-cli that is a shell script of this file: no server is reached. It answers as a
// healthy node does, and for the node and the command it is told to, as a redis-cli that cannot connect does: a message
// on stderr and exit status 1. CI proves the script against a real cluster.
const SCRIPT = fileURLToPath(new URL('../../redis/bootstrap-acl.sh', import.meta.url))
const PASSWORD = 'made-up-password-for-tests-only'
const NODES = ['node-one:6379', 'node-two:6379', 'node-three:6379']

const FAKE_REDIS_CLI = `#!/usr/bin/env bash
while [ "$1" != --no-auth-warning ]; do
	[ "$1" = -h ] && host=$2
	shift
done
shift
printf '%s %s %s %s %s\\n' "$host" "$1" "$2" "$3" "$4" >> "$CALLS"
if [ "$host" = "$FAIL_NODE" ]; then
	case "$*" in
	"$FAIL_ON"*)
		echo "Could not connect to Redis at $host:6379: Connection refused" >&2
		exit 1
		;;
	esac
fi
case "$1 $2" in
'CONFIG GET') printf 'aclfile\\n%s\\n' "$ACLFILE" ;;
'ACL DRYRUN')
	if [ "$4" = SET ]; then echo OK; else echo "This user has no permissions to access the 'not-qpanel' key"; fi
	;;
*) echo OK ;;
esac
`

let dir: string
let calls: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-bootstrap-acl-'))
  writeFileSync(join(dir, 'redis-cli'), FAKE_REDIS_CLI)
  chmodSync(join(dir, 'redis-cli'), 0o700)
  calls = join(dir, 'calls')
})

beforeEach(() => {
  writeFileSync(calls, '')
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function bootstrap(failure: { node?: string; on?: string; aclfile?: string } = {}) {
  const { status, stdout, stderr } = spawnSync('bash', [SCRIPT, 'dev', 'admin', ...NODES], {
    input: `made-up-admin-password\n${PASSWORD}\n${PASSWORD}\n`,
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
      CALLS: calls,
      FAIL_NODE: failure.node ?? '',
      FAIL_ON: failure.on ?? '',
      ACLFILE: failure.aclfile ?? ''
    },
    encoding: 'utf8'
  })
  return { status, stdout, stderr, calls: readFileSync(calls, 'utf8') }
}

const ok = (node: string) => `${node}: ok (qpanel_dev:* allowed, other keys denied)`

describe('redis/bootstrap-acl.sh', () => {
  it('creates, persists and checks the user on every node', () => {
    const run = bootstrap()

    expect(run.status).toBe(0)
    for (const node of NODES) expect(run.stdout).toContain(ok(node))
    expect(run.calls.match(/CONFIG REWRITE/g)).toHaveLength(3)
  })

  it.each([
    { label: 'cannot be reached at all', on: '', aclfile: '', says: 'node-two:6379: ACL SETUSER failed' },
    { label: 'is lost before its aclfile is read', on: 'CONFIG GET', aclfile: '', says: 'node-two:6379: user set, but NOT' },
    { label: 'is lost before CONFIG REWRITE', on: 'CONFIG REWRITE', aclfile: '', says: 'node-two:6379: user set, but NOT' },
    { label: 'is lost before ACL SAVE', on: 'ACL SAVE', aclfile: '/data/users.acl', says: 'node-two:6379: user set, but NOT' },
    { label: 'is lost before the first probe', on: 'ACL DRYRUN qpanel_dev SET', aclfile: '', says: 'node-two:6379: ACL DRYRUN' },
    { label: 'is lost before the second probe', on: 'ACL DRYRUN qpanel_dev GET', aclfile: '', says: 'node-two:6379: ACL DRYRUN' }
  ])('says so when a node $label, and still does the nodes after it', ({ on, aclfile, says }) => {
    const run = bootstrap({ node: 'node-two', on, aclfile })

    expect(run.status).toBe(1)
    expect(run.stderr).toContain(says)
    expect(run.stderr).toContain('Could not connect to Redis at node-two:6379')
    expect(run.stdout).toContain(ok('node-one:6379'))
    expect(run.stdout).toContain(ok('node-three:6379'))
    // A probe that never reached the node is not a refusal.
    if (on !== 'CONFIG REWRITE' && on !== 'ACL SAVE') expect(run.stdout).not.toContain(ok('node-two:6379'))
    expect(`${run.stdout}${run.stderr}`).not.toContain(PASSWORD)
  })
})
