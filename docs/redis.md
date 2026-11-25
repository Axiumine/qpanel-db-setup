# Redis: create the qPanel user and keyspace

How to give qPanel its own space on the LAN Redis Cluster: one ACL user, `qpanel`, that can read and
write only keys and channels starting with `qpanel:`. Run it once, from any machine that reaches the
nodes.

## What gets created

- **No database to create.** A Redis Cluster has only database 0, so qPanel cannot have its own numbered
  database. Its "database" is the keyspace `qpanel:*`. Keys appear on the first write, and the ACL user
  is what keeps qPanel inside that keyspace and every other project out of it.
- **One ACL user, `qpanel`, on every node.** ACL users are **not** replicated across a cluster: create
  the user on **every master and every replica**, and again on any node added later.

## 0. Before you start

- `redis-cli` 7 or later on your machine. The nodes need Redis **7.0 or later** (`ACL DRYRUN`,
  subcommand rules such as `-script|flush`, `CLUSTER SHARDS`). Check a node with:
  ```bash
  redis-cli -h <node> -p 6379 --user <admin> --askpass INFO server | grep redis_version
  ```
- An admin Redis user that can run `ACL` and `CONFIG` (often `default`), and its password.
- The list of all nodes, masters and replicas:
  ```bash
  redis-cli -h <any-node> -p 6379 --user <admin> --askpass CLUSTER NODES | awk '{print $2}' | cut -d@ -f1
  ```

## 1. Choose the password and hash it

```bash
openssl rand -base64 36            # the new password: keep it for REDIS_PASSWORD in .env.shared (step 5)

read -rsp 'qpanel password: ' QPW; echo
QHASH=$(printf '%s' "$QPW" | sha256sum | cut -d' ' -f1)
unset QPW
```

Redis receives only the SHA-256 hash (`#<hash>` in the rule below), so the plaintext never appears in a
command line, the shell history, the Redis log or `ACL LIST`.

## 2. Create the user on every node

```bash
ADMIN=default                                   # your admin user
NODES="192.168.100.21:6379 192.168.100.22:6379"  # EVERY master and replica, from step 0
read -rsp "password of $ADMIN: " REDISCLI_AUTH; echo; export REDISCLI_AUTH

for n in $NODES; do
  echo "== $n"
  redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN" \
    ACL SETUSER qpanel reset on "#$QHASH" \
      '~qpanel:*' resetchannels '&qpanel:*' \
      +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset \
      +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting \
      -@admin -@dangerous \
      -scan -randomkey -pubsub -function -fcall -fcall_ro \
      '-script|flush' '-script|kill' '-script|debug' \
      '+cluster|slots' '+cluster|shards' '+cluster|nodes' '+cluster|info' '+cluster|myid'
done
```

Each node must answer `OK`. Rerunning it is safe: `reset` rebuilds the user from scratch (and replaces
its password).

The same rule as a single line, to paste at a `redis-cli` prompt on one node (put the hash after `#`):

```
ACL SETUSER qpanel reset on #<hash> ~qpanel:* resetchannels &qpanel:* +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting -@admin -@dangerous -scan -randomkey -pubsub -function -fcall -fcall_ro -script|flush -script|kill -script|debug +cluster|slots +cluster|shards +cluster|nodes +cluster|info +cluster|myid
```

## 3. Persist it on every node

`ACL SETUSER` changes memory only: a restart would drop the user. Nodes started with an `aclfile`
save with `ACL SAVE`; the others write the user into `redis.conf` with `CONFIG REWRITE`.

```bash
for n in $NODES; do
  cli=(redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN")
  if [ -n "$("${cli[@]}" CONFIG GET aclfile | sed -n 2p)" ]; then
    echo "$n: $("${cli[@]}" ACL SAVE)"
  else
    echo "$n: $("${cli[@]}" CONFIG REWRITE)"
  fi
done
```

## 4. Verify

On every node, one allowed and one denied command:

```bash
for n in $NODES; do
  cli=(redis-cli -h "${n%:*}" -p "${n##*:}" --user "$ADMIN")
  echo "$n allowed: $("${cli[@]}" ACL DRYRUN qpanel SET qpanel:check 1)"      # expect: OK
  echo "$n denied:  $("${cli[@]}" ACL DRYRUN qpanel GET other:key)"           # expect: ... no permissions ...
done
unset REDISCLI_AUTH
```

Then a real login as `qpanel` in cluster mode (`-c` follows redirects to the right node):

```bash
redis-cli -c -h <node> -p 6379 --user qpanel --askpass SET qpanel:check ok     # OK
redis-cli -c -h <node> -p 6379 --user qpanel --askpass DEL qpanel:check        # (integer) 1
redis-cli -c -h <node> -p 6379 --user qpanel --askpass KEYS '*'                # NOPERM
```

## 5. Fill `.env.shared`

In the workspace root's `.env.shared` (template `env.shared.example`). The names are fixed by
`@axiumine/koa-utils`:

```
REDIS_IS_CLUSTER=1
REDIS_DB1_HOST=<node>       # any three nodes; the client discovers the rest
REDIS_DB1_PORT=6379
REDIS_DB2_HOST=<node>
REDIS_DB2_PORT=6379
REDIS_DB3_HOST=<node>
REDIS_DB3_PORT=6379
REDIS_USERNAME=qpanel
REDIS_PASSWORD=<the password from step 1>
REDIS_KEY=qpanel:           # trailing colon required: it is prepended to every key as is
```

## What the rules mean

| Rule | Effect |
|---|---|
| `reset` | Start from an empty user: no password, no keys, no commands |
| `on #<hash>` | Enabled; password checked against its SHA-256 hash |
| `~qpanel:*` | Only keys starting with `qpanel:` |
| `resetchannels &qpanel:*` | Only Pub/Sub channels starting with `qpanel:` |
| `+@connection … +@scripting` | Data commands (strings, hashes, lists, sets, sorted sets, streams, bitmaps, HyperLogLog, geo), `MULTI`/`EXEC`, Pub/Sub, `EVAL`, `AUTH`/`HELLO`/`PING` |
| `-@admin -@dangerous` | No `CONFIG`, `ACL`, `FLUSHALL`, `FLUSHDB`, `KEYS`, `INFO`, `MONITOR`, `DEBUG`, `SHUTDOWN`, `CLIENT LIST/KILL`, `MIGRATE`, `RESTORE`, `SORT` |
| `-scan -randomkey -pubsub` | These skip the key/channel filter and would list the other projects' key and channel names |
| `-function -fcall -fcall_ro` | Functions are global to the server: no loading, deleting or flushing the other projects' libraries |
| `-script\|flush -script\|kill -script\|debug` | No emptying the shared script cache, killing another project's running script, or blocking the server in script debug mode |
| `+cluster\|slots … +cluster\|myid` | Read-only topology commands the cluster client needs to find the nodes |

Tested on Redis 8.0.2 with `ACL DRYRUN`: every command above that should run returns `OK`, every
command that should not is refused.

## Keys that move together: hash tags

A cluster spreads keys over nodes by hash slot. A command, transaction or Lua script that touches
several keys fails with `CROSSSLOT` unless they all hash to the same slot. qPanel writes such keys with
a hash tag: `qpanel:{<group>}:<rest>`, for example `qpanel:{family:<id>}:refresh` and
`qpanel:{family:<id>}:access`. The ACL is unaffected: they still start with `qpanel:`.

## Later

**Change the password with no downtime.** On every node, add the new hash next to the old one, switch
the services, then remove the old one, and persist (step 3):

```
ACL SETUSER qpanel #<new hash>
# update REDIS_PASSWORD in .env.shared and restart the services, then:
ACL SETUSER qpanel !<old hash>
```

Rerunning step 2 also changes the password, but at once: services keep failing until they restart
with the new one.

**A node joins the cluster.** Run steps 2–4 on that node only.

**Remove qPanel.** On every node, `ACL DELUSER qpanel` and persist (step 3). The keys stay until you
delete them as admin, master by master:
`redis-cli -h <master> -p 6379 --user <admin> --askpass --scan --pattern 'qpanel:*' | xargs -r redis-cli -h <master> -p 6379 --user <admin> --askpass DEL`
(check first what `--scan` lists).

## Script

`redis/bootstrap-acl.sh` in this repo performs steps 1–4 in one go, with the same rules, and prompts for
both passwords:

```bash
redis/bootstrap-acl.sh <admin-user> <host:port> [<host:port> ...]
```
