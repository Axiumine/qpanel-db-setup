# Redis: qPanel ACL users, setup with the script on db1

The quick way on the gio.lan cluster. Overview, environments, cluster facts and the meaning of each rule:
[redis.md](redis.md). The same setup by hand, on any cluster: [redis-setup-manual.md](redis-setup-manual.md).

**Requirements:** the cluster is still the one in [The gio.lan cluster](redis.md#the-giolan-cluster)
(db1, db2, db3, each with an `aclfile`). Check it there first if in doubt.

db1 has an ACL script, called `acl.sh` here (it is not in this repo; use its real name). It runs one ACL
command on db1, db2 and db3, then `ACL SAVE` on each, then compares `ACL LIST` across the three. Before
using it, set `USER="default"` and the password of `default` inside it.

## Steps

The same five steps create each environment's user: `qpanel_dev` now, `qpanel_staging` and
`qpanel_prod` when you deploy them. Run them as root on db1, once per user, with a new password each time.

1. Choose the user, and enter the admin password (kept out of the shell history):
   ```bash
   U=qpanel_dev     # qpanel_dev, qpanel_staging or qpanel_prod
   read -rsp 'Password of default: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
   ```
2. Generate the user's password and its hash:
   ```bash
   PW=$(redis-cli -h db1 --user default --no-auth-warning ACL GENPASS)
   HASH=$(printf '%s' "$PW" | sha256sum | cut -d' ' -f1)
   echo "$PW"     # copy it: this is REDIS_PASSWORD of this environment
   ```
3. Create the user on db1, db2, db3 and save it. Keep the quotes: unquoted, `&` would send the command
   to the background and `|` would start a pipe.
   ```bash
   ./acl.sh ACL SETUSER "$U" reset on "#$HASH" \
     "~$U:*" resetchannels "&$U:*" \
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
4. Test as the new user:
   ```bash
   q() { redis-cli -c -h db1 --user "$U" --pass "$PW" --no-auth-warning "$@"; }
   q SET "$U:check" ok     # OK
   q GET other:key         # NOPERM
   q DEL "$U:check"        # (integer) 1
   ```
5. Print the lines for the environment's `.env.shared`, copy them, then clear the shell:
   ```bash
   printf 'REDIS_USERNAME=%s\nREDIS_PASSWORD=%s\nREDIS_KEY=%s:\n' "$U" "$PW" "$U"
   unset REDISCLI_AUTH PW HASH
   ```
   `REDIS_IS_CLUSTER=1` and the three nodes (`192.168.100.201` to `.203`, port `6379`) are already in
   `env.shared.example`, the same for every environment.

These lines go in the `.env.shared` of the machine that runs the environment: `qpanel_dev` on this PC,
`qpanel_staging` on the staging machine, `qpanel_prod` on the production machine.
