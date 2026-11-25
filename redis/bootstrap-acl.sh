#!/usr/bin/env bash
# qPanel — Redis Cluster ACL bootstrap.
#
# Creates (or resets) the ACL user `qpanel` on every node of the cluster: keys and Pub/Sub channels
# limited to `qpanel:*`, data commands only (no @admin, no @dangerous, nothing that lists or flushes
# what other projects own), plus the read-only CLUSTER subcommands a cluster client needs to discover
# the topology. Manual steps and the meaning of each rule: docs/redis.md.
#
# ⚠️ Redis keeps ACL users per node — they are NOT propagated across a cluster. List every master AND
# every replica, and run this again whenever a node is added.
#
# Usage (from any machine that reaches the nodes, redis-cli 7+):
#
#   BEs/qpanel-db-setup/redis/bootstrap-acl.sh [--tls] <admin-user> <host:port> [<host:port> ...]
#
# It asks, at hidden prompts, for the admin user's password and for the new `qpanel` password (twice).
# The `qpanel` password reaches Redis only as its SHA-256 hash (`#<hex>` rule), so the plaintext never
# appears in a command line, the shell history, the Redis log or `ACL LIST`. The admin password is
# handed to redis-cli through REDISCLI_AUTH, never on the command line.
#
# Each node then persists its ACL: `ACL SAVE` when it runs with an aclfile, `CONFIG REWRITE` otherwise.
# Finally ACL DRYRUN proves the user may touch `qpanel:*` and may not touch anything else.
#
# The services connect through @axiumine/koa-utils, with keys set in .env.shared (env.shared.example):
# REDIS_IS_CLUSTER=1, any three of these nodes as REDIS_DB1..3_HOST / _PORT, REDIS_USERNAME=qpanel,
# REDIS_PASSWORD (the plaintext chosen here) and REDIS_KEY=qpanel: (inside the ACL's qpanel:* pattern).

set -euo pipefail

tls=()
if [[ ${1:-} == --tls ]]; then
	tls=(--tls)
	shift
fi
if (( $# < 2 )); then
	echo "usage: $0 [--tls] <admin-user> <host:port> [<host:port> ...]" >&2
	exit 64
fi
admin=$1
shift

read -rsp "Password of Redis user ${admin}: " admin_pw
echo
read -rsp "New password for Redis user qpanel: " pw1
echo
read -rsp "Repeat it: " pw2
echo
if [[ $pw1 != "$pw2" ]]; then
	echo "The two passwords differ." >&2
	exit 1
fi
if (( ${#pw1} < 24 )); then
	echo "Use at least 24 characters (e.g. openssl rand -base64 36)." >&2
	exit 1
fi
hash=$(printf '%s' "$pw1" | sha256sum | cut -d' ' -f1)
unset pw1 pw2

export REDISCLI_AUTH=$admin_pw
unset admin_pw

# Same rules as docs/redis.md, which explains each one.
rules=(
	reset on "#$hash"
	'~qpanel:*'
	resetchannels '&qpanel:*'
	+@connection +@transaction +@keyspace +@string +@hash +@list +@set +@sortedset
	+@stream +@bitmap +@hyperloglog +@geo +@pubsub +@scripting
	-@admin -@dangerous
	-scan -randomkey -pubsub -function -fcall -fcall_ro
	'-script|flush' '-script|kill' '-script|debug'
	'+cluster|slots' '+cluster|shards' '+cluster|nodes' '+cluster|info' '+cluster|myid'
)

failed=0
for node in "$@"; do
	host=${node%:*}
	port=${node##*:}
	cli=(redis-cli "${tls[@]}" -h "$host" -p "$port" --user "$admin" --no-auth-warning)

	out=$("${cli[@]}" ACL SETUSER qpanel "${rules[@]}" 2>&1)
	if [[ $out != OK ]]; then
		echo "$node: ACL SETUSER failed: $out" >&2
		failed=1
		continue
	fi

	aclfile=$("${cli[@]}" CONFIG GET aclfile 2>&1 | sed -n 2p)
	if [[ -n $aclfile ]]; then
		out=$("${cli[@]}" ACL SAVE 2>&1)
	else
		out=$("${cli[@]}" CONFIG REWRITE 2>&1)
	fi
	if [[ $out != OK ]]; then
		echo "$node: user set, but NOT persisted (a restart would drop it): $out" >&2
		failed=1
	fi

	allowed=$("${cli[@]}" ACL DRYRUN qpanel SET qpanel:bootstrap-check 1 2>&1)
	denied=$("${cli[@]}" ACL DRYRUN qpanel GET not-qpanel 2>&1)
	if [[ $allowed == OK && $denied != OK ]]; then
		echo "$node: ok (qpanel:* allowed, other keys denied)"
	else
		echo "$node: unexpected DRYRUN result — allowed: '$allowed', denied: '$denied'" >&2
		failed=1
	fi
done

exit "$failed"
