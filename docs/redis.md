# Redis: qPanel ACL user

Gives qPanel its own space on the LAN Redis Cluster: one ACL user, `qpanel`, that can read and write only
keys and Pub/Sub channels starting with `qpanel:`, and only with data commands.

**Requirements:** Redis **8.10.3 or later** on every node, in cluster mode, and `redis-cli` from the same
release on the machine you work from.

Every command in this file was run, as written, on a local Redis 8.10.3 test cluster. The checks in
[The gio.lan cluster](#the-giolan-cluster) were run on the real one.

## Contents

- [Overview](#overview)
- [The gio.lan cluster](#the-giolan-cluster)
- [Quick setup on db1](#quick-setup-on-db1)
- [Manual setup](#manual-setup)
  - [Before you start](#before-you-start)
  - [1. Generate the password](#1-generate-the-password)
  - [2. Create the user on every node](#2-create-the-user-on-every-node)
  - [3. Persist the user](#3-persist-the-user)
  - [4. Verify](#4-verify)
  - [5. Configure qPanel](#5-configure-qpanel)
- [ACL rules reference](#acl-rules-reference)
- [Hash tags](#hash-tags)
- [Operations](#operations)
- [Script](#script)

## Overview

| Item | Value |
|---|---|
| User | `qpanel` |
| Keys | `qpanel:*` |
| Pub/Sub channels | `qpanel:*` |
| Database | `0`, the only one a cluster has |
| Commands | Data commands only: no admin, no server-wide or cross-project commands |
| Password | Stored on the nodes as its SHA-256 hash only |

A Redis Cluster has a single database, so there is no database to create. qPanel's database is its
keyspace, `qpanel:*`. Keys appear on the first write, and the ACL user is what keeps qPanel inside that
keyspace and the other projects out of it.

> **ACL users are per node.** A cluster does not replicate them, so every step below runs on all nodes,
> masters and replicas. Repeat steps 2 to 4 whenever a node joins the cluster.

## The gio.lan cluster

| Item | Value |
|---|---|
| Nodes | `db1` = `192.168.100.201:6379`, `db2` = `192.168.100.202:6379`, `db3` = `192.168.100.203:6379` |
| Roles | 3 masters, no replicas |
| ACL file | `/etc/redis/users.acl` on every node, so `ACL SAVE` persists the users |
| Admin user | `default` |

With no replicas there is no failover: while a node is down, the keys stored on it are unavailable.

To check these facts again (as root on db1):

```bash
read -rsp 'Password of default: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
redis-cli -h db1 --user default --no-auth-warning CLUSTER NODES        # one line per node
for h in db1 db2 db3; do redis-cli -h $h --user default --no-auth-warning CONFIG GET aclfile; done
```

`CLUSTER NODES` must list exactly db1, db2 and db3, and each `aclfile` must be followed by a path. A new
node means adding it to the ACL script below; an empty `aclfile` means that node needs `CONFIG REWRITE`
instead of `ACL SAVE`.

## Quick setup on db1

db1 has an ACL script, called `acl.sh` here (it is not in this repo; use its real name). It runs one ACL
command on db1, db2 and db3, then `ACL SAVE` on each, then compares `ACL LIST` across the three. Before
using it, set `USER="default"` and the password of `default` inside it.

Run as root on db1:

1. Admin password, kept out of the shell history:
   ```bash
   read -rsp 'Password of default: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
   ```
2. Generate the `qpanel` password and its hash:
   ```bash
   QPANEL_PW=$(redis-cli -h db1 --user default --no-auth-warning ACL GENPASS)
   QPANEL_HASH=$(printf '%s' "$QPANEL_PW" | sha256sum | cut -d' ' -f1)
   echo "$QPANEL_PW"     # copy it: this is REDIS_PASSWORD
   ```
3. Create the user on db1, db2, db3 and save it. Keep the single quotes: unquoted, `&` would send the
   command to the background and `|` would start a pipe.
   ```bash
   ./acl.sh ACL SETUSER qpanel reset on "#$QPANEL_HASH" \
     '~qpanel:*' resetchannels '&qpanel:*' \
     +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset \
     +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting \
     -@admin -@dangerous \
     -scan -randomkey -pubsub -function -fcall -fcall_ro \
     '-script|flush' '-script|kill' '-script|debug' \
     '+cluster|slots' '+cluster|shards' '+cluster|info'
   ```
   Each node must print `OK` twice, once for `ACL SETUSER` and once for `ACL SAVE`, then the script
   prints `✓ ACL sincronizzati`. ⚠️ Check the `OK` lines, not the ✓: the script prints the ✓ even when a
   command fails, because `redis-cli` exits 0 when Redis replies with an error.
4. Test as `qpanel`, then clear the shell:
   ```bash
   q() { redis-cli -c -h db1 --user qpanel --pass "$QPANEL_PW" --no-auth-warning "$@"; }
   q SET qpanel:check ok     # OK
   q GET other:key           # NOPERM
   q DEL qpanel:check        # (integer) 1
   unset REDISCLI_AUTH QPANEL_PW QPANEL_HASH
   ```
5. Fill in the workspace root's `.env.shared`:
   ```
   REDIS_IS_CLUSTER=1
   REDIS_DB1_HOST=192.168.100.201
   REDIS_DB1_PORT=6379
   REDIS_DB2_HOST=192.168.100.202
   REDIS_DB2_PORT=6379
   REDIS_DB3_HOST=192.168.100.203
   REDIS_DB3_PORT=6379
   REDIS_USERNAME=qpanel
   REDIS_PASSWORD=<the password from step 2>
   REDIS_KEY=qpanel:
   ```

## Manual setup

The same result by hand, from any machine that reaches the nodes, on any cluster.

### Before you start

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

### 1. Generate the password

Let Redis generate a 256-bit random password, and keep its SHA-256 hash for the next step:

```bash
QPANEL_PW=$(redis-cli -h "${SEED%:*}" -p "${SEED##*:}" --user "$ADMIN" ACL GENPASS)
QPANEL_HASH=$(printf '%s' "$QPANEL_PW" | sha256sum | cut -d' ' -f1)
echo "$QPANEL_PW"           # copy it: it becomes REDIS_PASSWORD in step 5
```

Only `QPANEL_HASH` is sent to the nodes, so the password itself never appears in an `ACL SETUSER`
command, in `ACL LIST` / `ACL GETUSER` or in the shell history.

### 2. Create the user on every node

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

### 3. Persist the user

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

### 4. Verify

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

### 5. Configure qPanel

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

## ACL rules reference

| Rule | Effect |
|---|---|
| `reset` | Start from an empty user: no password, no keys, no channels, no commands |
| `on` | User enabled |
| `#<hash>` | Password, checked against its SHA-256 hash |
| `~qpanel:*` | Read and write only keys starting with `qpanel:` |
| `resetchannels &qpanel:*` | Publish and subscribe only on channels starting with `qpanel:` |
| `+@connection` | `AUTH`, `HELLO`, `PING`, `SELECT`, `READONLY`, `CLIENT SETNAME` / `SETINFO` |
| `+@transaction` | `MULTI`, `EXEC`, `DISCARD`, `WATCH` |
| `+@keyspace` | `DEL`, `UNLINK`, `EXISTS`, `EXPIRE`, `TTL`, `TYPE`, `RENAME`, … |
| `+@string` … `+@geo` | The core data types: strings, hashes (with field expiry, `HSETEX` / `HGETEX`), lists, sets, sorted sets, streams, bitmaps, HyperLogLog, geo |
| `+@pubsub` | `PUBLISH`, `SUBSCRIBE`, sharded Pub/Sub, limited by the channel rule |
| `+@scripting` | `EVAL`, `EVALSHA`, `SCRIPT LOAD`; a script may touch only the keys it declares |
| `-@admin -@dangerous` | No `ACL`, `CONFIG`, `INFO`, `FLUSHALL`, `FLUSHDB`, `KEYS`, `MONITOR`, `DEBUG`, `SHUTDOWN`, `CLIENT LIST` / `KILL`, `MIGRATE`, `RESTORE`, `SORT` |
| `-scan -randomkey -pubsub` | These ignore the key and channel rules and would reveal other projects' key and channel names |
| `-function -fcall -fcall_ro` | Functions are server-wide: no loading, deleting or flushing other projects' libraries |
| `-script\|flush -script\|kill -script\|debug` | No emptying the shared script cache, no killing another project's script, no blocking the server in script debug mode |
| `+cluster\|slots +cluster\|shards +cluster\|info` | Read-only topology commands; node-redis discovers the cluster with `CLUSTER SLOTS` |

Not granted on purpose: the data types Redis 8 ships beyond the core ones (JSON, Search and Query, time
series, vector sets, Bloom and the other probabilistic types). qPanel does not use them, and Search
indexes are server-wide.

## Hash tags

A cluster spreads keys over its nodes by hash slot, and a command, transaction or Lua script that touches
several keys fails with `CROSSSLOT` unless all of them hash to the same slot. Keys that qPanel changes
together carry a hash tag, the part in braces, which alone decides the slot:

```
qpanel:{family:<id>}:refresh
qpanel:{family:<id>}:access
```

They still start with `qpanel:`, so the ACL applies unchanged.

## Operations

### Change the password with no downtime

A user may hold several passwords at once, so the old one keeps working until the services have moved.

1. Note the current hash: `ACL GETUSER qpanel` lists it under `passwords`.
2. Generate a new password and hash (step 1).
3. Add the new hash, on every node:
   ```bash
   all_nodes ACL SETUSER qpanel "#$QPANEL_HASH"
   ```
4. Put the new password in `REDIS_PASSWORD` and restart the qPanel services.
5. Remove the old hash, on every node, then persist (step 3):
   ```bash
   all_nodes ACL SETUSER qpanel '!<old hash>'
   ```

Rerunning step 2 also changes the password, but at once: the services fail until they restart with the
new one.

### A node joins the cluster

Rebuild `NODES` (Before you start), then run steps 2 to 4 again. On the nodes that already have the user
they change nothing.

### Find out why a command is refused

```bash
all_nodes ACL LOG 10
```

Each entry names the user, the command, and the key or channel that was refused.

### Remove qPanel

1. Delete its keys, as admin, on each master (check the list before deleting). One key per `UNLINK`:
   several keys in one call fail with `CROSSSLOT` unless they share a slot.
   ```bash
   redis-cli -h <master> -p 6379 --user "$ADMIN" --scan --pattern 'qpanel:*'
   redis-cli -h <master> -p 6379 --user "$ADMIN" --scan --pattern 'qpanel:*' \
     | xargs -r -n 1 redis-cli -h <master> -p 6379 --user "$ADMIN" UNLINK
   ```
2. Delete the user on every node, then persist (step 3):
   ```bash
   all_nodes ACL DELUSER qpanel
   ```

## Script

`redis/bootstrap-acl.sh` in this repo does steps 1 to 4 in one go, with the same rules, and prompts for
both passwords:

```bash
redis/bootstrap-acl.sh <admin-user> <host:port> [<host:port> ...]
```
