# Redis: qPanel ACL users, manual setup

The same result by hand, from any machine that reaches the nodes, on any cluster. Overview and the meaning
of each rule: [redis.md](redis.md). With a cluster-wide ACL helper script, [redis-setup-script.md](redis-setup-script.md)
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

## Before you start

Steps 1 to 5 create one environment's user: `qpanel_dev` now, `qpanel_staging` and `qpanel_prod` when
you deploy them ([environments](redis.md#environments)). Run them once per user, with a new password
each time.

Run this once in the shell you will use. The admin user needs the `ACL`, `CONFIG` and `CLUSTER`
commands; often it is `default`.

```bash
U=qpanel_dev                # the user to create: qpanel_dev, qpanel_staging or qpanel_prod
SEED=<node-1>:6379          # any node of the cluster, as host:port
ADMIN=default               # admin user
read -rsp "Password of $ADMIN: " REDISCLI_AUTH && echo && export REDISCLI_AUTH

# Every node of the cluster, masters and replicas, as host:port
NODES=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" CLUSTER NODES | awk '{print $2}' | cut -d@ -f1)
echo "$NODES"

# all_nodes <command>: run a Redis command on every node, as the admin user
all_nodes() { for n in $NODES; do printf '%-22s ' "$n"; redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN" "$@"; done; }
```

`REDISCLI_AUTH` keeps the admin password off the command line and out of the shell history.

`all_nodes_stdin` is for the one command that carries a password hash: a hash given as an argument shows in the process list of
the machine for as long as the command runs, so this helper takes the command line on standard input and hands it to `redis-cli`
the same way (`printf` is a shell builtin, so its arguments are not a process).

```bash
# all_nodes_stdin: read one command line on standard input and run it on every node, as the admin user
all_nodes_stdin() {
  local line; line=$(cat)
  for n in $NODES; do printf '%-22s ' "$n"; printf '%s\n' "$line" | redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN"; done
}
```

`all_nodes` is a plain loop on purpose. `redis-cli --cluster call` would be shorter, but it reads every
argument that starts with `-` as one of its own options, so it cannot send ACL rules such as `-@admin`.

Check that every node runs 8.10.3 or later:

```bash
all_nodes EVAL 'return redis.REDIS_VERSION' 0
```

## 1. Generate the password

Let Redis generate a 256-bit random password, and keep its SHA-256 hash for the next step:

```bash
PW=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" ACL GENPASS)
HASH=$(printf '%s' "$PW" | sha256sum | cut -d' ' -f1)
echo "$PW"                  # copy it: it becomes REDIS_PASSWORD in step 5
```

Only `HASH` is sent to the nodes, so the password itself never appears in an `ACL SETUSER`
command, in `ACL LIST` / `ACL GETUSER` or in the shell history. `HASH` itself is sent over standard input in the next step.

## 2. Create the user on every node

```bash
RULES=(
  reset on "#$HASH" "~$U:*" resetchannels "&$U:*"
  +@connection +@keyspace +@string +@hash +@list +@set +@sortedset
  +@stream +@bitmap +@hyperloglog +@geo +@pubsub
  -@admin -@dangerous -scan -randomkey -pubsub
  '+cluster|slots' '+cluster|shards' '+cluster|info'
)
{ printf 'ACL SETUSER "%s"' "$U"; printf ' "%s"' "${RULES[@]}"; echo; } | all_nodes_stdin
```

Transactions and scripting are left out on purpose ([the reasons](redis.md#acl-rules-reference)). Every node must answer `OK`. The command is safe to rerun: `reset` rebuilds the user from scratch.

The same command as one line, for a `redis-cli` prompt on a single node (here for `qpanel_dev`; put
the hash after `#`):

```
ACL SETUSER qpanel_dev reset on #<hash> ~qpanel_dev:* resetchannels &qpanel_dev:* +@connection +@keyspace +@string +@hash +@list +@set +@sortedset +@stream +@bitmap +@hyperloglog +@geo +@pubsub -@admin -@dangerous -scan -randomkey -pubsub +cluster|slots +cluster|shards +cluster|info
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
all_nodes ACL DRYRUN "$U" SET "$U:check" 1     # OK
all_nodes ACL DRYRUN "$U" GET other:key        # User qpanel_dev has no permissions to access the 'other:key' key
all_nodes ACL DRYRUN "$U" FLUSHALL             # User qpanel_dev has no permissions to run the 'flushall' command
```

Then log in as the user (`-c` follows the cluster's redirects to the right node):

```bash
q() { REDISCLI_AUTH="$PW" redis-cli -c -h "${SEED%:*}" -p "${SEED##*:}" --user "$U" --no-auth-warning "$@"; }
q PING                      # PONG
q SET "$U:check" ok         # OK
q DEL "$U:check"            # (integer) 1
q GET other:key             # NOPERM No permissions to access a key
q KEYS '*'                  # NOPERM User qpanel_dev has no permissions to run the 'keys' command
```

Once a second user exists, check that the two cannot reach each other's keys:

```bash
all_nodes ACL DRYRUN qpanel_dev GET qpanel_prod:key   # User qpanel_dev has no permissions to access the 'qpanel_prod:key' key
all_nodes ACL DRYRUN qpanel_prod GET qpanel_dev:key   # User qpanel_prod has no permissions to access the 'qpanel_dev:key' key
```

## 5. Configure qPanel

In the `.env.shared` of the machine that runs the environment (workspace root, template
`env.shared.example`). The names are fixed by `@axiumine/koa-utils`:

| Key | Value |
|---|---|
| `REDIS_IS_CLUSTER` | `1` |
| `REDIS_DB1_HOST`, `REDIS_DB1_PORT` | a node of the cluster |
| `REDIS_DB2_HOST`, `REDIS_DB2_PORT` | another node |
| `REDIS_DB3_HOST`, `REDIS_DB3_PORT` | a third node (the client discovers the rest) |
| `REDIS_USERNAME` | the user: `qpanel_dev`, `qpanel_staging` or `qpanel_prod` |
| `REDIS_PASSWORD` | the password from step 1 |
| `REDIS_KEY` | the user plus a colon: `qpanel_dev:`, `qpanel_staging:` or `qpanel_prod:` (the colon is required: it is prepended to every key as is) |

Print the three lines, copy them, then clear the shell:

```bash
printf 'REDIS_USERNAME=%s\nREDIS_PASSWORD=%s\nREDIS_KEY=%s:\n' "$U" "$PW" "$U"
unset REDISCLI_AUTH PW HASH OLD_HASH
```
