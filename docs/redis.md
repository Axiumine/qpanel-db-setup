# Redis: qPanel ACL users

Gives each qPanel environment its own space on a shared Redis Cluster: one ACL user per environment,
`qpanel_dev`, `qpanel_staging` and `qpanel_prod`, that can read and write only keys and Pub/Sub channels
starting with its own name and a colon, and only with data commands.

**Requirements:** Redis **8.10.3 or later** on every node, in cluster mode, and `redis-cli` from the same
release on the machine you work from.

Every command in this file and in the two setup guides was run, as written, on a local Redis 8.10.3 test cluster. The checks in
[The Redis cluster](#the-redis-cluster) were run on a real cluster.

## Contents

- [Overview](#overview)
- [Environments](#environments)
- [The Redis cluster](#the-redis-cluster)
- [Setup](#setup)
- [ACL rules reference](#acl-rules-reference)
- [Hash tags](#hash-tags)
- [Operations](#operations)
- [Script](#script)

## Overview

| Item | Value |
|---|---|
| User | `qpanel_<env>`: `qpanel_dev`, `qpanel_staging`, `qpanel_prod` |
| Keys | `qpanel_<env>:*` |
| Pub/Sub channels | `qpanel_<env>:*` |
| Database | `0`, the only one a cluster has |
| Commands | Data commands only: no admin, no server-wide or cross-project commands |
| Password | One per user, stored on the nodes as its SHA-256 hash only |

A Redis Cluster has a single database, so there is no database to create. Each environment's database
is its keyspace, `qpanel_<env>:*`. Keys appear on the first write, and the ACL user is what keeps each
environment inside its keyspace and everything else out of it.

> **ACL users are per node.** A cluster does not replicate them, so every setup creates the user on all
> nodes, masters and replicas, and must run again whenever a node joins the cluster.

## Environments

| | Development (a developer's machine) | Staging | Production |
|---|---|---|---|
| User | `qpanel_dev` | `qpanel_staging` | `qpanel_prod` |
| Keys and Pub/Sub channels | `qpanel_dev:*` | `qpanel_staging:*` | `qpanel_prod:*` |
| `REDIS_KEY` | `qpanel_dev:` | `qpanel_staging:` | `qpanel_prod:` |
| Create it | now | before the first staging deploy | before the first production deploy |

A developer's machine runs both the app and the integration tests with `qpanel_dev`. The tests put `test:` after the
prefix (`qpanel_dev:test:`), so they never touch the app's keys. CI uses its own throwaway cluster.

Every name ends with its environment on purpose, as in PostgreSQL: a `_dev` value in a production env
file stands out, and each user is refused every other environment's keys. ⚠️ Never put one environment's
keys under another's prefix (e.g. `qpanel_prod:staging:`): that user could then read and overwrite them.

## The Redis cluster

The facts below are the same on any cluster qPanel runs on. `<node-1>`, `<node-2>`, ... stand for your cluster's nodes
(`host:port`, port `6379` unless you changed it); the nodes are listed in the settings file of each environment.

| Item | Value |
|---|---|
| Nodes | every node of the cluster, masters and replicas, as `host:port` |
| Roles | masters, and replicas if the cluster has them |
| ACL file | an `aclfile` on every node (for example `/etc/redis/users.acl`), so `ACL SAVE` persists the users |
| Admin user | the user that may run `ACL`, `CONFIG` and `CLUSTER`; often `default` |

On a cluster without replicas there is no failover: while a node is down, the keys stored on it are unavailable.

To check these facts (from any machine that reaches the nodes, as the admin user):

```bash
read -rsp 'Password of the admin user: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
redis-cli -h <node-1> --user default --no-auth-warning CLUSTER NODES        # one line per node
for h in <node-1> <node-2> <node-3>; do redis-cli -h $h --user default --no-auth-warning CONFIG GET aclfile; done
```

`CLUSTER NODES` must list exactly the nodes you expect, and each `aclfile` must be followed by a path. A new
node means adding it to your cluster-wide ACL helper, if you use one ([setup with the script](redis-setup-script.md)),
and running the setup again for it; an empty `aclfile` means that node needs `CONFIG REWRITE` instead of `ACL SAVE`.

## Setup

All three ways create the same users with the same rules, one environment per run.

| Way | Where | Guide |
|---|---|---|
| A cluster-wide ACL helper script | on the machine that holds it, if your cluster has one | [redis-setup-script.md](redis-setup-script.md) |
| By hand | any machine that reaches the nodes, any cluster | [redis-setup-manual.md](redis-setup-manual.md) |
| `redis/bootstrap-acl.sh` | this repo, any machine that reaches the nodes | [Script](#script) |

## ACL rules reference

| Rule | Effect |
|---|---|
| `reset` | Start from an empty user: no password, no keys, no channels, no commands |
| `on` | User enabled |
| `#<hash>` | Password, checked against its SHA-256 hash |
| `~qpanel_<env>:*` | Read and write only keys starting with `qpanel_<env>:` |
| `resetchannels &qpanel_<env>:*` | Publish and subscribe only on channels starting with `qpanel_<env>:` |
| `+@connection` | `AUTH`, `HELLO`, `PING`, `SELECT`, `READONLY`, `CLIENT SETNAME` / `SETINFO` |
| `+@keyspace` | `DEL`, `UNLINK`, `EXISTS`, `EXPIRE`, `TTL`, `TYPE`, `RENAME`, … |
| `+@string` … `+@geo` | The core data types: strings, hashes (with field expiry, `HSETEX` / `HGETEX`), lists, sets, sorted sets, streams, bitmaps, HyperLogLog, geo |
| `+@pubsub` | `PUBLISH`, `SUBSCRIBE`, sharded Pub/Sub, limited by the channel rule |
| `-@admin -@dangerous` | No `ACL`, `CONFIG`, `INFO`, `FLUSHALL`, `FLUSHDB`, `KEYS`, `MONITOR`, `DEBUG`, `SHUTDOWN`, `CLIENT LIST` / `KILL`, `MIGRATE`, `RESTORE`, `SORT` |
| `-scan -randomkey -pubsub` | These ignore the key and channel rules and would reveal other projects' key and channel names |
| `+cluster\|slots +cluster\|shards +cluster\|info` | Read-only topology commands; node-redis discovers the cluster with `CLUSTER SLOTS` |

Not granted on purpose:

- **Transactions and scripting** (`MULTI`, `EXEC`, `WATCH`, `EVAL`, `EVALSHA`, `FCALL`, `FUNCTION`, `SCRIPT`). qPanel sends none of them,
  and a script that never ends blocks a node for every project that shares the cluster. Checked on 2026-12-14: `qpanel-common`, the
  four services and their tests send none, and neither does any module of `@axiumine/koa-utils` that they import (it has `multi()`
  chains in session helpers qPanel does not use). Code that needs one needs this rule changed first, with a reason.
- **The data types Redis 8 ships beyond the core ones** (JSON, Search and Query, time series, vector sets, Bloom and the other
  probabilistic types). qPanel does not use them, and Search indexes are server-wide.

## Hash tags

A cluster spreads keys over its nodes by hash slot, and a command that touches several keys fails with
`CROSSSLOT` unless all of them hash to the same slot. Keys that qPanel changes
together carry a hash tag, the part in braces, which alone decides the slot:

```
<REDIS_KEY>{family:<id>}:refresh      e.g. qpanel_prod:{family:<id>}:refresh
<REDIS_KEY>{family:<id>}:access       e.g. qpanel_prod:{family:<id>}:access
```

They still start with the environment's prefix, so the ACL applies unchanged.

## Operations

The commands below use `all_nodes` and `U` (the environment's user, e.g. `U=qpanel_prod`) from
[Before you start](redis-setup-manual.md#before-you-start). With a cluster-wide ACL helper script, the helper followed by the same
`ACL` command does the same on every node, and saves.

### Change the password with no downtime

A user may hold several passwords at once, so the old one keeps working until the services have moved.

1. Note the current hash in `OLD_HASH`: `ACL GETUSER $U` lists it under `passwords`.
2. Generate a new password and hash ([manual step 1](redis-setup-manual.md#1-generate-the-password)).
3. Add the new hash, on every node, over standard input so that it is not an argument
   ([`all_nodes_stdin`](redis-setup-manual.md#before-you-start)):
   ```bash
   printf 'ACL SETUSER "%s" "#%s"\n' "$U" "$HASH" | all_nodes_stdin
   ```
4. Put the new password in that environment's `REDIS_PASSWORD` and restart its services.
5. Remove the old hash, on every node, then persist ([manual step 3](redis-setup-manual.md#3-persist-the-user)):
   ```bash
   printf 'ACL SETUSER "%s" "!%s"\n' "$U" "$OLD_HASH" | all_nodes_stdin
   ```

Rerunning [manual step 2](redis-setup-manual.md#2-create-the-user-on-every-node) also changes the password, but at once: the services fail until they restart with the
new one.

### A node joins the cluster

Rebuild `NODES` ([Before you start](redis-setup-manual.md#before-you-start)), then run steps 2 to 4 of the manual setup
again for each user (`qpanel_dev`, `qpanel_staging`, `qpanel_prod`). On the nodes that already have a user
they change nothing. With a cluster-wide ACL helper script: add the node to its server list, then rerun its step 3 for
each user.

### Find out why a command is refused

```bash
all_nodes ACL LOG 10
```

Each entry names the user, the command, and the key or channel that was refused.

### Remove an environment

1. Delete its keys, as admin, on each master (check the list before deleting). One key per `UNLINK`:
   several keys in one call fail with `CROSSSLOT` unless they share a slot.
   ```bash
   redis-cli -h <master> -p 6379 --user "$ADMIN" --scan --pattern "$U:*"
   redis-cli -h <master> -p 6379 --user "$ADMIN" --scan --pattern "$U:*" \
     | xargs -r -n 1 redis-cli -h <master> -p 6379 --user "$ADMIN" UNLINK
   ```
2. Delete the user on every node, then persist ([manual step 3](redis-setup-manual.md#3-persist-the-user)):
   ```bash
   all_nodes ACL DELUSER "$U"
   ```

## Script

`redis/bootstrap-acl.sh` in this repo does steps 1 to 4 of the [manual setup](redis-setup-manual.md)
in one go, for one environment (`dev`, `staging` or `prod`), with the same rules, and prompts for both
passwords:

```bash
redis/bootstrap-acl.sh <env> <admin-user> <host:port> [<host:port> ...]
redis/bootstrap-acl.sh dev default <node-1>:6379 <node-2>:6379 <node-3>:6379
```

A node that fails, because it cannot be reached or because it answers something else, is named with the reason and the
nodes after it are still done; the script then exits 1. Running it again is safe: it resets the user on every node listed.
