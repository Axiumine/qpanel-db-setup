# Redis: qPanel ACL users, setup with a cluster-wide ACL helper script

The quick way when your cluster has an ACL helper script (see below). Overview, environments, cluster facts and the meaning of each rule:
[redis.md](redis.md). The same setup by hand, on any cluster: [redis-setup-manual.md](redis-setup-manual.md).

**Requirements:** the cluster is the one described in [The Redis cluster](redis.md#the-redis-cluster)
(every node with an `aclfile`). Check it there first if in doubt.

One machine of the cluster holds an ACL helper script, called `acl.sh` here (it is not in this repo; use its real name
and its machine). It runs one ACL command on every node of the cluster, then `ACL SAVE` on each, then compares `ACL LIST`
across the nodes. Before using it, set the admin user (`default`) and its password inside it. Without such a helper, use
the [manual setup](redis-setup-manual.md) or `redis/bootstrap-acl.sh`.

## Steps

The same five steps create each environment's user: `qpanel_dev` now, `qpanel_staging` and
`qpanel_prod` when you deploy them. Run them on the machine that holds the helper, once per user, with a new password each time.

1. Choose the user, and enter the admin password (kept out of the shell history):
   ```bash
   U=qpanel_dev     # qpanel_dev, qpanel_staging or qpanel_prod
   read -rsp 'Password of default: ' REDISCLI_AUTH && echo && export REDISCLI_AUTH
   ```
2. Generate the user's password and its hash:
   ```bash
   PW=$(redis-cli -h <node-1> --user default --no-auth-warning ACL GENPASS)
   HASH=$(printf '%s' "$PW" | sha256sum | cut -d' ' -f1)
   echo "$PW"     # copy it: this is REDIS_PASSWORD of this environment
   ```
3. Create the user on every node and save it. Keep the quotes: unquoted, `&` would send the command
   to the background and `|` would start a pipe. ⚠️ A helper takes the command as arguments, so the password hash is in the
   process list of this machine while it runs. The hash cannot log in, but it lets a local user guess a weak password:
   qPanel's is 256 random bits, and `redis/bootstrap-acl.sh` and the [manual setup](redis-setup-manual.md#2-create-the-user-on-every-node)
   keep the hash off the command line altogether.
   ```bash
   ./acl.sh ACL SETUSER "$U" reset on "#$HASH" \
     "~$U:*" resetchannels "&$U:*" \
     +@connection +@keyspace +@string +@hash +@list +@set +@sortedset \
     +@stream +@bitmap +@hyperloglog +@geo +@pubsub \
     -@admin -@dangerous \
     -scan -randomkey -pubsub \
     '+cluster|slots' '+cluster|shards' '+cluster|info'
   ```
   Each node must print `OK` twice, once for `ACL SETUSER` and once for `ACL SAVE`, then the script
   prints its confirmation. ⚠️ Check the `OK` lines, not the confirmation: the script prints it even when a
   command fails, because `redis-cli` exits 0 when Redis replies with an error.
4. Test as the new user:
   ```bash
   q() { REDISCLI_AUTH="$PW" redis-cli -c -h <node-1> --user "$U" --no-auth-warning "$@"; }
   q SET "$U:check" ok     # OK
   q GET other:key         # NOPERM
   q DEL "$U:check"        # (integer) 1
   ```
5. Print the lines for the environment's `.env.shared`, copy them, then clear the shell:
   ```bash
   printf 'REDIS_USERNAME=%s\nREDIS_PASSWORD=%s\nREDIS_KEY=%s:\n' "$U" "$PW" "$U"
   unset REDISCLI_AUTH PW HASH
   ```
   `REDIS_IS_CLUSTER=1` and the nodes of the cluster are set once in
   `env.shared.example`, the same for every environment.

These lines go in the `.env.shared` of the machine that runs the environment: `qpanel_dev` on a developer's machine,
`qpanel_staging` on the staging machine, `qpanel_prod` on the production machine.
