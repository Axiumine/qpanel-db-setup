# Redis: qPanel ACL user, manual setup

The same result by hand, from any machine that reaches the nodes, on any cluster. Overview and the meaning
of each rule: [redis.md](redis.md). On the gio.lan cluster, [redis-setup-script.md](redis-setup-script.md)
is quicker.

**Requirements:** Redis **8.10.3 or later** on every node, in cluster mode, and `redis-cli` from the same
release on the machine you work from.

## Contents

- [Before you start](#before-you-start)
- [1. Generate the password](#1-generate-the-password)
- [2. Create the user on every node](#2-create-the-user-on-every-node)
- [3. Persist the user](#3-persist-the-user)
- [4. Verify](#4-verify)
- [5. Configure qPanel](#5-configure-qpanel)
- [Staging user](#staging-user)

## Before you start

Run this once in the shell you will use. The admin user needs the `ACL`, `CONFIG` and `CLUSTER`
commands; often it is `default`.

```bash
SEED=192.168.100.201:6379   # any node of the cluster
ADMIN=default               # admin user
read -rsp "Password of $ADMIN: " REDISCLI_AUTH && echo && export REDISCLI_AUTH

# Every node of the cluster, masters and replicas, as host:port
NODES=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" CLUSTER NODES | awk '{print $2}' | cut -d@ -f1)
echo "$NODES"

# all_nodes <command>: run a Redis command on every node, as the admin user
all_nodes() { for n in $NODES; do printf '%-22s ' "$n"; redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN" "$@"; done; }
```

`REDISCLI_AUTH` keeps the admin password off the command line and out of the shell history.

`all_nodes` is a plain loop on purpose. `redis-cli --cluster call` would be shorter, but it reads every
argument that starts with `-` as one of its own options, so it cannot send ACL rules such as `-@admin`.

Check that every node runs 8.10.3 or later:

```bash
all_nodes EVAL 'return redis.REDIS_VERSION' 0
```

## 1. Generate the password

Let Redis generate a 256-bit random password, and keep its SHA-256 hash for the next step:

```bash
QPANEL_PW=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" ACL GENPASS)
QPANEL_HASH=$(printf '%s' "$QPANEL_PW" | sha256sum | cut -d' ' -f1)
echo "$QPANEL_PW"           # copy it: it becomes REDIS_PASSWORD in step 5
```

Only `QPANEL_HASH` is sent to the nodes, so the password itself never appears in an `ACL SETUSER`
command, in `ACL LIST` / `ACL GETUSER` or in the shell history.

## 2. Create the user on every node

```bash
all_nodes ACL SETUSER qpanel reset on "#$QPANEL_HASH" \
  '~qpanel:*' resetchannels '&qpanel:*' \
  +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset \
  +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting \
  -@admin -@dangerous \
  -scan -randomkey -pubsub -function -fcall -fcall_ro \
  '-script|flush' '-script|kill' '-script|debug' \
  '+cluster|slots' '+cluster|shards' '+cluster|info'
```

Every node must answer `OK`. The command is safe to rerun: `reset` rebuilds the user from scratch.

The same command as one line, for a `redis-cli` prompt on a single node (put the hash after `#`):

```
ACL SETUSER qpanel reset on #<hash> ~qpanel:* resetchannels &qpanel:* +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting -@admin -@dangerous -scan -randomkey -pubsub -function -fcall -fcall_ro -script|flush -script|kill -script|debug +cluster|slots +cluster|shards +cluster|info
```

## 3. Persist the user

`ACL SETUSER` changes memory only, and a restart would drop the user. How to save it depends on how each
node keeps its users:

```bash
all_nodes CONFIG GET aclfile
```

Each node prints `aclfile` followed by a line with the path, empty when there is none.

| The node has | Command |
|---|---|
| an `aclfile` path | `ACL SAVE` |
| no `aclfile` (users live in `redis.conf`) | `CONFIG REWRITE` |

```bash
all_nodes ACL SAVE          # nodes with an aclfile
all_nodes CONFIG REWRITE    # nodes without one
```

Every node must answer `OK`.

## 4. Verify

On every node, one allowed and two refused commands:

```bash
all_nodes ACL DRYRUN qpanel SET qpanel:check 1     # OK
all_nodes ACL DRYRUN qpanel GET other:key          # User qpanel has no permissions to access the 'other:key' key
all_nodes ACL DRYRUN qpanel FLUSHALL               # User qpanel has no permissions to run the 'flushall' command
```

Then log in as `qpanel` (`-c` follows the cluster's redirects to the right node):

```bash
q() { redis-cli -c -h "${SEED%:*}" -p "${SEED##*:}" --user qpanel --pass "$QPANEL_PW" --no-auth-warning "$@"; }
q PING                      # PONG
q SET qpanel:check ok       # OK
q DEL qpanel:check          # (integer) 1
q GET other:key             # NOPERM No permissions to access a key
q KEYS '*'                  # NOPERM User qpanel has no permissions to run the 'keys' command
```

When done, clear the shell:

```bash
unset REDISCLI_AUTH QPANEL_PW QPANEL_HASH
```

## 5. Configure qPanel

In the workspace root's `.env.shared` (template `env.shared.example`). The names are fixed by
`@axiumine/koa-utils`:

| Key | Value |
|---|---|
| `REDIS_IS_CLUSTER` | `1` |
| `REDIS_DB1_HOST`, `REDIS_DB1_PORT` | a node of the cluster |
| `REDIS_DB2_HOST`, `REDIS_DB2_PORT` | another node |
| `REDIS_DB3_HOST`, `REDIS_DB3_PORT` | a third node (the client discovers the rest) |
| `REDIS_USERNAME` | `qpanel` |
| `REDIS_PASSWORD` | the password from step 1 |
| `REDIS_KEY` | `qpanel:` (trailing colon required: it is prepended to every key as is) |

## Staging user

Steps 1 to 4 again for the staging user, `qpanel_staging`, with a new password. If you cleared the shell
after step 4, redo [Before you start](#before-you-start) first.

```bash
STAGING_PW=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" ACL GENPASS)
STAGING_HASH=$(printf '%s' "$STAGING_PW" | sha256sum | cut -d' ' -f1)
echo "$STAGING_PW"          # copy it: this is REDIS_PASSWORD on staging

all_nodes ACL SETUSER qpanel_staging reset on "#$STAGING_HASH" \
  '~qpanel_staging:*' resetchannels '&qpanel_staging:*' \
  +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset \
  +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting \
  -@admin -@dangerous \
  -scan -randomkey -pubsub -function -fcall -fcall_ro \
  '-script|flush' '-script|kill' '-script|debug' \
  '+cluster|slots' '+cluster|shards' '+cluster|info'
```

Every node must answer `OK`. Persist as in [step 3](#3-persist-the-user), then check that the two users
cannot reach each other's keys:

```bash
all_nodes ACL DRYRUN qpanel_staging SET qpanel_staging:check 1   # OK
all_nodes ACL DRYRUN qpanel_staging GET qpanel:key               # User qpanel_staging has no permissions to access the 'qpanel:key' key
all_nodes ACL DRYRUN qpanel GET qpanel_staging:key               # User qpanel has no permissions to access the 'qpanel_staging:key' key
unset REDISCLI_AUTH STAGING_PW STAGING_HASH
```

The staging deployment's `.env.shared` takes the keys of step 5 with `REDIS_USERNAME=qpanel_staging`,
this password, and `REDIS_KEY=qpanel_staging:`.
