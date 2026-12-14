#!/usr/bin/env bash
# qPanel — Redis Cluster ACL bootstrap.
#
# Creates (or resets) one environment's ACL user, `qpanel_<env>`, on every node of the cluster: keys and
# Pub/Sub channels limited to `qpanel_<env>:*`, data commands only (no @admin, no @dangerous, nothing that lists or flushes
# what other projects own), plus the read-only CLUSTER subcommands a cluster client needs to discover
# the topology. Manual steps: docs/redis-setup-manual.md. The meaning of each rule: docs/redis.md.
#
# ⚠️ Redis keeps ACL users per node — they are NOT propagated across a cluster. List every master AND
# every replica, and run this again whenever a node is added.
#
# Usage (from any machine that reaches the nodes, redis-cli 7+):
#
#   BEs/qpanel-db-setup/redis/bootstrap-acl.sh [--tls] <env> <admin-user> <host:port> [<host:port> ...]
#
# <env> is dev (a developer's machine: the app and the integration tests, which use the prefix qpanel_dev:test:),
# staging or prod. Each has its own user and password; none can reach another's keys.
#
# It asks, at hidden prompts, for the admin user's password and for the new user's password (twice).
# That password reaches Redis only as its SHA-256 hash (`#<hex>` rule), so the plaintext never
# appears in a command line, the shell history, the Redis log or `ACL LIST`. The hash itself goes to
# redis-cli over its standard input, not as an argument, so it is not in a process list either (`printf`
# is a shell builtin: its arguments are not a process). The admin password is handed to redis-cli
# through REDISCLI_AUTH, never on the command line.
#
# Transactions and scripting are not granted: qPanel sends no MULTI, WATCH or EVAL, and one endless
# script would block every node of the shared cluster for every project (docs/redis.md).
#
# Each node then persists its ACL: `ACL SAVE` when it runs with an aclfile, `CONFIG REWRITE` otherwise.
# Finally ACL DRYRUN proves the user may touch `qpanel_<env>:*` and may not touch anything else.
#
# The services connect through @axiumine/koa-utils, with keys set in .env.shared (env.shared.example):
# REDIS_IS_CLUSTER=1, any three of these nodes as REDIS_DB1..3_HOST / _PORT, REDIS_USERNAME=qpanel_<env>,
# REDIS_PASSWORD (the plaintext chosen here) and REDIS_KEY=qpanel_<env>: (inside the ACL's pattern).

set -euo pipefail

tls=()
if [[ ${1:-} == --tls ]]; then
	tls=(--tls)
	shift
fi
if (( $# < 3 )); then
	echo "usage: $0 [--tls] <env> <admin-user> <host:port> [<host:port> ...]   (env: dev, staging or prod)" >&2
	exit 64
fi
case $1 in
dev | staging | prod) user=qpanel_$1 ;;
*)
	echo "Unknown environment '$1': use dev, staging or prod (the tests use dev's user)." >&2
	exit 64
	;;
esac
admin=$2
shift 2

read -rsp "Password of Redis user ${admin}: " admin_pw
echo
read -rsp "New password for Redis user ${user}: " pw1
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
	"~${user}:*"
	resetchannels "&${user}:*"
	+@connection +@keyspace +@string +@hash +@list +@set +@sortedset
	+@stream +@bitmap +@hyperloglog +@geo +@pubsub
	-@admin -@dangerous
	-scan -randomkey -pubsub
	'+cluster|slots' '+cluster|shards' '+cluster|info'
)

# `ACL SETUSER <user> <rules>` as one line for redis-cli's standard input, every word in double quotes (none holds a
# quote or a backslash). redis-cli runs one command per line when it is not a terminal.
set_user_line() {
	printf 'ACL SETUSER "%s"' "$user"
	printf ' "%s"' "${rules[@]}"
	printf '\n'
}

failed=0
for node in "$@"; do
	host=${node%:*}
	port=${node##*:}
	cli=(redis-cli "${tls[@]}" -h "$host" -p "$port" --user "$admin" --no-auth-warning)

	# Every call is judged where it is made. redis-cli exits non-zero when it cannot reach the node, and under
	# `set -e` an assignment left unjudged would end the script there, silently, with the later nodes untouched.
	if ! out=$(set_user_line | "${cli[@]}" 2>&1) || [[ $out != OK ]]; then
		echo "$node: ACL SETUSER failed: $out" >&2
		failed=1
		continue
	fi

	if ! reply=$("${cli[@]}" CONFIG GET aclfile 2>&1); then
		echo "$node: user set, but NOT persisted (a restart would drop it): $reply" >&2
		failed=1
		continue
	fi
	aclfile=$(sed -n 2p <<< "$reply")
	if [[ -n $aclfile ]]; then
		persist=(ACL SAVE)
	else
		persist=(CONFIG REWRITE)
	fi
	if ! out=$("${cli[@]}" "${persist[@]}" 2>&1) || [[ $out != OK ]]; then
		echo "$node: user set, but NOT persisted (a restart would drop it): $out" >&2
		failed=1
	fi

	# The exit status matters here too: a probe that never reached the node answers something other than OK, which is
	# not a refusal.
	denied=''
	if ! allowed=$("${cli[@]}" ACL DRYRUN "$user" SET "${user}:bootstrap-check" 1 2>&1) ||
		! denied=$("${cli[@]}" ACL DRYRUN "$user" GET not-qpanel 2>&1); then
		echo "$node: ACL DRYRUN failed: ${denied:-$allowed}" >&2
		failed=1
	elif [[ $allowed == OK && $denied != OK ]]; then
		echo "$node: ok (${user}:* allowed, other keys denied)"
	else
		echo "$node: unexpected DRYRUN result — allowed: '$allowed', denied: '$denied'" >&2
		failed=1
	fi
done

exit "$failed"
