# Redis: qPanel ACL user

Gives qPanel its own space on the LAN Redis Cluster: one ACL user, `qpanel`, that can read and write only
keys and Pub/Sub channels starting with `qpanel:`, and only with data commands. Staging gets its own
user, `qpanel_staging`: [Staging](#staging).

**Requirements:** Redis **8.10.3 or later** on every node, in cluster mode, and `redis-cli` from the same
release on the machine you work from.

Every command in this file and in the two setup guides was run, as written, on a local Redis 8.10.3 test cluster. The checks in
[The gio.lan cluster](#the-giolan-cluster) were run on the real one.

## Contents

- [Overview](#overview)
- [The gio.lan cluster](#the-giolan-cluster)
- [Setup](#setup)
- [Staging](#staging)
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

> **ACL users are per node.** A cluster does not replicate them, so every setup creates the user on all
> nodes, masters and replicas, and must run again whenever a node joins the cluster.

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
node means adding it to the ACL script ([setup with the script](redis-setup-script.md)); an empty
`aclfile` means that node needs `CONFIG REWRITE` instead of `ACL SAVE`.

## Setup

All three ways create the same user with the same rules.

| Way | Where | Guide |
|---|---|---|
| The ACL script on db1 | as root on db1, gio.lan cluster only | [redis-setup-script.md](redis-setup-script.md) |
| By hand | any machine that reaches the nodes, any cluster | [redis-setup-manual.md](redis-setup-manual.md) |
| `redis/bootstrap-acl.sh` | this repo, any machine that reaches the nodes; production user only | [Script](#script) |

## Staging

Staging is where a release is checked before it goes to production. It shares the cluster but gets its
own user, so a staging deployment's password cannot read or change production keys, and the reverse:

| | Production | Staging |
|---|---|---|
| User | `qpanel` | `qpanel_staging` |
| Keys and Pub/Sub channels | `qpanel:*` | `qpanel_staging:*` |
| `REDIS_KEY` | `qpanel:` | `qpanel_staging:` |

The two patterns never overlap: `qpanel:*` needs a colon right after `qpanel`, so it does not match
`qpanel_staging:…`. ⚠️ Never use `qpanel:staging:` as the staging prefix: it falls inside `qpanel:*`, so
production could read and overwrite staging keys.

Every other rule is the same as production. Steps: [with the script on db1](redis-setup-script.md#staging-user)
or [by hand](redis-setup-manual.md#staging-user).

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

On staging the same keys start with `qpanel_staging:`, e.g. `qpanel_staging:{family:<id>}:refresh`.

They still start with `qpanel:`, so the ACL applies unchanged.

## Operations

The commands below use `all_nodes` from [Before you start](redis-setup-manual.md#before-you-start). On db1, the ACL
script followed by the same `ACL` command does the same on db1, db2 and db3, and saves.

### Change the password with no downtime

A user may hold several passwords at once, so the old one keeps working until the services have moved.

1. Note the current hash: `ACL GETUSER qpanel` lists it under `passwords`.
2. Generate a new password and hash ([manual step 1](redis-setup-manual.md#1-generate-the-password)).
3. Add the new hash, on every node:
   ```bash
   all_nodes ACL SETUSER qpanel "#$QPANEL_HASH"
   ```
4. Put the new password in `REDIS_PASSWORD` and restart the qPanel services.
5. Remove the old hash, on every node, then persist ([manual step 3](redis-setup-manual.md#3-persist-the-user)):
   ```bash
   all_nodes ACL SETUSER qpanel '!<old hash>'
   ```

Rerunning [manual step 2](redis-setup-manual.md#2-create-the-user-on-every-node) also changes the password, but at once: the services fail until they restart with the
new one.

### A node joins the cluster

Rebuild `NODES` ([Before you start](redis-setup-manual.md#before-you-start)), then run steps 2 to 4 of the manual setup
again. On the nodes that already have the user they change nothing. With the script on db1: add the node to
its server list, then rerun its step 3.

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
2. Delete the user on every node, then persist ([manual step 3](redis-setup-manual.md#3-persist-the-user)):
   ```bash
   all_nodes ACL DELUSER qpanel
   ```

## Script

`redis/bootstrap-acl.sh` in this repo does steps 1 to 4 of the [manual setup](redis-setup-manual.md) in one go, with the same rules, and prompts for
both passwords:

```bash
redis/bootstrap-acl.sh <admin-user> <host:port> [<host:port> ...]
```
