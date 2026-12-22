import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

// redis/bootstrap-acl.sh against a redis-cli that is a shell script of this file: no server is reached. It answers as a
// healthy node does, and for the node and the command it is told to, as a redis-cli that cannot connect does: a message
// on stderr and exit status 1. CI proves the script against a real cluster. Like redis-cli, it takes the command from its
// standard input when it is given none as arguments, and it records both: what a process list would show (ARGV) and what
// the node would be sent (COMMANDS).
const SCRIPT = fileURLToPath(new URL('../../redis/bootstrap-acl.sh', import.meta.url))
const PASSWORD = 'made-up-password-for-tests-only'
const NODES = ['node-one:6379', 'node-two:6379', 'node-three:6379']

const FAKE_REDIS_CLI = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$ARGV"
while [ "$1" != --no-auth-warning ]; do
	[ "$1" = -h ] && host=$2
	shift
done
shift
if [ $# = 0 ]; then
	IFS= read -r line
	eval "set -- $line"
fi
printf '%s\\n' "$*" >> "$COMMANDS"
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
let argv: string
let commands: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'qpanel-bootstrap-acl-'))
  writeFileSync(join(dir, 'redis-cli'), FAKE_REDIS_CLI)
  chmodSync(join(dir, 'redis-cli'), 0o700)
  calls = join(dir, 'calls')
  argv = join(dir, 'argv')
  commands = join(dir, 'commands')
})

beforeEach(() => {
  for (const file of [calls, argv, commands]) writeFileSync(file, '')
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
      ARGV: argv,
      COMMANDS: commands,
      FAIL_NODE: failure.node ?? '',
      FAIL_ON: failure.on ?? '',
      ACLFILE: failure.aclfile ?? ''
    },
    encoding: 'utf8'
  })
  return {
    status,
    stdout,
    stderr,
    calls: readFileSync(calls, 'utf8'),
    argv: readFileSync(argv, 'utf8'),
    commands: readFileSync(commands, 'utf8')
  }
}

// What the rule list says after the key and channel patterns, word for word.
const GRANTED = [
  '+@connection +@keyspace +@string +@hash +@list +@set +@sortedset',
  '+@stream +@bitmap +@hyperloglog +@geo +@pubsub',
  '-@admin -@dangerous',
  '-scan -randomkey -pubsub',
  '+cluster|slots +cluster|shards +cluster|info'
].join(' ')

const ok = (node: string) => `${node}: ok (qpanel_dev:* allowed, other keys denied)`

describe('redis/bootstrap-acl.sh', () => {
  it('creates, persists and checks the user on every node', () => {
    const run = bootstrap()

    expect(run.status).toBe(0)
    for (const node of NODES) expect(run.stdout).toContain(ok(node))
    expect(run.calls.match(/CONFIG REWRITE/g)).toHaveLength(3)
  })

  it('sends the hash of the password over standard input, never as an argument', () => {
    const run = bootstrap()
    // SHA-256 of PASSWORD, taken from `sha256sum`, not from the hashing this test checks.
    const hash = '088c2dfe673b7741f5e13490f4898f6037d3259cee130c6ea857d03c1ff20083'

    expect(run.argv).not.toContain(hash)
    expect(run.argv).not.toContain('SETUSER')
    expect(run.commands.split('\n').filter((line) => line.startsWith('ACL SETUSER qpanel_dev reset on '))).toEqual(
      NODES.map(() => `ACL SETUSER qpanel_dev reset on #${hash} ~qpanel_dev:* resetchannels &qpanel_dev:* ${GRANTED}`)
    )
    expect(`${run.stdout}${run.stderr}${run.argv}${run.commands}`).not.toContain(PASSWORD)
  })

  it('grants no transaction and no scripting: qPanel sends no MULTI, WATCH or EVAL', () => {
    const { commands: sent } = bootstrap()

    expect(sent).not.toMatch(/transaction|scripting|script\||function|fcall/i)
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
