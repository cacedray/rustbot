#!/bin/bash
# Creates the application's MongoDB user on a FRESH data volume.
#
# The official mongo image only runs /docker-entrypoint-initdb.d/* when the data
# directory is empty, so this file covers exactly one case: a brand new stack (a
# fresh test stack, or the eventual VPS move). An EXISTING deployment has data in
# its volume, so this never runs there — use ops/mongo-enable-auth.sh instead,
# which creates the same two users in place before --auth is switched on.
#
# The root user itself is created by the entrypoint from MONGO_INITDB_ROOT_*.
# This adds a least-privilege user for the backend: readWrite on its own
# database only, so a leaked application credential cannot read the admin
# database, add users, or drop other databases.
#
# Sourced (not executed) by the entrypoint when the file isn't marked +x — which
# it usually isn't on a Windows checkout — so it deliberately does NOT touch
# shell options like `set -e`: that would apply to the entrypoint itself.

if [ -z "$MONGO_APP_USER" ] || [ -z "$MONGO_APP_PASSWORD" ]; then
	echo "init-users: MONGO_APP_USER/MONGO_APP_PASSWORD not set - no application user created" >&2
else
	echo "init-users: creating application user '$MONGO_APP_USER' on '$MONGO_INITDB_DATABASE'"
	mongosh --quiet \
		-u "$MONGO_INITDB_ROOT_USERNAME" \
		-p "$MONGO_INITDB_ROOT_PASSWORD" \
		--authenticationDatabase admin \
		"$MONGO_INITDB_DATABASE" \
		--eval "db.createUser({
			user: '$MONGO_APP_USER',
			pwd: '$MONGO_APP_PASSWORD',
			roles: [{ role: 'readWrite', db: '$MONGO_INITDB_DATABASE' }]
		})"
fi
