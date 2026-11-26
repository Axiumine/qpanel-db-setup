# Redis: qPanel ACL user, setup with the script on db1

The quick way on the gio.lan cluster. Overview, cluster facts and the meaning of each rule:
[redis.md](redis.md). The same setup by hand, on any cluster: [redis-setup-manual.md](redis-setup-manual.md).

**Requirements:** the cluster is still the one in [The gio.lan cluster](redis.md#the-giolan-cluster)
(db1, db2, db3, each with an `aclfile`). Check it there first if in doubt.

db1 has an ACL script, called `acl.sh` here (it is not in this repo; use its real name). It runs one ACL
command on db1, db2 and db3, then `ACL SAVE` on each, then compares `ACL LIST` across the three. Before
using it, set `USER="default"` and the password of `default` inside it.

## Production user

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

## Staging user

The same steps for the staging user, `qpanel_staging`, as root on db1. Use a new password, never the
production one.

1. Admin password (skip it if `REDISCLI_AUTH` is still exported):
   ```bash
   read -rsp 'Password of default: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
   ```
2. Generate the staging password and its hash:
   ```bash
   STAGING_PW=$(redis-cli -h db1 --user default --no-auth-warning ACL GENPASS)
   STAGING_HASH=$(printf '%s' "$STAGING_PW" | sha256sum | cut -d' ' -f1)
   echo "$STAGING_PW"     # copy it: this is REDIS_PASSWORD on staging
   ```
3. Create the user on db1, db2, db3 and save it:
   ```bash
   ./acl.sh ACL SETUSER qpanel_staging reset on "#$STAGING_HASH" \
     '~qpanel_staging:*' resetchannels '&qpanel_staging:*' \
     +@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset \
     +@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting \
     -@admin -@dangerous \
     -scan -randomkey -pubsub -function -fcall -fcall_ro \
     '-script|flush' '-script|kill' '-script|debug' \
     '+cluster|slots' '+cluster|shards' '+cluster|info'
   ```
   As for production: each node must print `OK` twice.
4. Test as `qpanel_staging`, then clear the shell:
   ```bash
   s() { redis-cli -c -h db1 --user qpanel_staging --pass "$STAGING_PW" --no-auth-warning "$@"; }
   s SET qpanel_staging:check ok   # OK
   s GET qpanel:check              # NOPERM: production keys are out of reach
   s DEL qpanel_staging:check      # (integer) 1
   unset REDISCLI_AUTH STAGING_PW STAGING_HASH
   ```
5. In the **staging deployment's** `.env.shared`, the same keys as step 5 above, except:
   ```
   REDIS_USERNAME=qpanel_staging
   REDIS_PASSWORD=<the password from step 2>
   REDIS_KEY=qpanel_staging:
   ```
