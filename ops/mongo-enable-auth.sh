#!/usr/bin/env bash
# One-time migration: create MongoDB's users on a stack that is ALREADY running
# without authentication, so that `--auth` can be switched on without locking the
# backend out of its own database.
#
# Why this script exists at all: the mongo image's init hooks only fire on an
# empty data directory. Both live stacks have data, so nothing would create the
# users, and a deploy that flips --auth first would simply take the platform
# down. Run this BEFORE pulling the compose change.
#
# Idempotent: an existing user is updated (roles + password) rather than failing.
#
# Usage:
#   MONGO_ROOT_USER=root \
#   MONGO_ROOT_PASSWORD=... \
#   MONGO_APP_USER=rustbot \
#   MONGO_APP_PASSWORD=... \
#   ./ops/mongo-enable-auth.sh [container] [database]
#
# Defaults: container "mongodb" (prod; use "test-mongodb" for the test stack),
# database "rustplusbot".
#
# Generate passwords with `openssl rand -hex 24`. Hex on purpose: the credentials
# ride inside a mongodb:// URI, where base64's +, / and = would each need
# percent-encoding and one forgotten escape is a boot failure.
set -euo pipefail

CONTAINER="${1:-mongodb}"
DATABASE="${2:-rustplusbot}"

: "${MONGO_ROOT_USER:?set MONGO_ROOT_USER}"
: "${MONGO_ROOT_PASSWORD:?set MONGO_ROOT_PASSWORD}"
: "${MONGO_APP_USER:?set MONGO_APP_USER}"
: "${MONGO_APP_PASSWORD:?set MONGO_APP_PASSWORD}"

echo "==> creating users in container '$CONTAINER', database '$DATABASE'"

# No credentials on this call on purpose: at this point the server still runs
# without --auth, which is the only window in which the first user can be made.
docker exec -i "$CONTAINER" mongosh --quiet <<EOF
const rootUser = "$MONGO_ROOT_USER";
const rootPwd  = "$MONGO_ROOT_PASSWORD";
const appUser  = "$MONGO_APP_USER";
const appPwd   = "$MONGO_APP_PASSWORD";
const appDb    = "$DATABASE";

function upsertUser(dbHandle, user, pwd, roles) {
  const exists = dbHandle.getUser(user) !== null;
  if (exists) {
    dbHandle.updateUser(user, { pwd: pwd, roles: roles });
    print("updated existing user " + user + " on " + dbHandle.getName());
  } else {
    dbHandle.createUser({ user: user, pwd: pwd, roles: roles });
    print("created user " + user + " on " + dbHandle.getName());
  }
}

// Break-glass administrator. Not used by any service — the backend gets the
// scoped user below, so a leaked application credential is not an admin one.
upsertUser(db.getSiblingDB("admin"), rootUser, rootPwd, [{ role: "root", db: "admin" }]);

// The backend's own credential: readWrite on its database and nothing else.
upsertUser(db.getSiblingDB(appDb), appUser, appPwd, [{ role: "readWrite", db: appDb }]);
EOF

echo "==> verifying the application credential authenticates"
docker exec -i "$CONTAINER" mongosh --quiet \
	-u "$MONGO_APP_USER" -p "$MONGO_APP_PASSWORD" \
	--authenticationDatabase "$DATABASE" "$DATABASE" \
	--eval 'print("auth ok, collections: " + db.getCollectionNames().length)'

cat <<'NEXT'

==> Users are in place. Next, in order:
    1. Put MONGO_ROOT_USER / MONGO_ROOT_PASSWORD / MONGO_APP_USER /
       MONGO_APP_PASSWORD into the stack's .env (chmod 600).
    2. Deploy the compose change:  docker compose -f <file> up -d --no-deps mongodb
       (mongod restarts WITH --auth; the backend's current connection drops)
    3. Recreate the backend so it picks up the credentialed URI:
       docker compose -f <file> up -d --no-deps backend
    4. Verify:  docker logs <backend> | tail   (no MongoTimeout/auth errors)
       and an unauthenticated shell is now refused:
       docker exec -it <container> mongosh --quiet --eval 'db.getCollectionNames()'
       -> "command listCollections requires authentication"
NEXT
