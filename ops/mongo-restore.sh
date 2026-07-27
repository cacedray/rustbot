#!/usr/bin/env bash
# Restore a mongo-backup.sh archive. Exists mainly so the RESTORE DRILL is easy
# enough that it actually happens — an untested backup is a rumour.
#
# Usage:
#   ./ops/mongo-restore.sh /srv/backups/rustplusbot/rustplusbot-20260727T030000Z.archive.gz
#
# Environment:
#   CONTAINER     mongo container name        (default: mongodb)
#   DATABASE      database to restore INTO    (default: rustplusbot)
#   DROP=1        drop the target collections before restoring (default: off)
#   MONGO_APP_USER / MONGO_APP_PASSWORD      (required once --auth is on)
#
# DRILL (do this on the TEST stack, never as your first attempt on prod):
#   1. CONTAINER=test-mongodb ./ops/mongo-backup.sh
#   2. DATABASE=restoredrill CONTAINER=test-mongodb ./ops/mongo-restore.sh <archive>
#   3. docker exec -it test-mongodb mongosh restoredrill --eval 'db.users.countDocuments()'
#      -> compare against the live count. THAT number is what proves the backup.
#   4. drop the drill database again.
set -euo pipefail

ARCHIVE="${1:?usage: mongo-restore.sh <archive.gz>}"
CONTAINER="${CONTAINER:-mongodb}"
DATABASE="${DATABASE:-rustplusbot}"

[ -f "$ARCHIVE" ] || { echo "no such archive: $ARCHIVE" >&2; exit 1; }

AUTH_ARGS=()
if [ -n "${MONGO_APP_USER:-}" ]; then
	# Restoring into a DIFFERENT database than the app user owns needs the root
	# credential — the scoped user is readWrite on its own database only.
	AUTH_ARGS=(-u "$MONGO_APP_USER" -p "${MONGO_APP_PASSWORD:?}" --authenticationDatabase "${AUTH_DB:-$DATABASE}")
fi

DROP_ARGS=()
if [ "${DROP:-0}" = "1" ]; then
	echo "==> DROP=1: existing collections in '$DATABASE' will be replaced"
	DROP_ARGS=(--drop)
fi

echo "==> restoring $(basename "$ARCHIVE") into $CONTAINER:$DATABASE"
# nsFrom/nsTo rewrite the namespace so an archive taken from rustplusbot can be
# restored into a scratch database for the drill without touching the real one.
docker exec -i "$CONTAINER" mongorestore \
	"${AUTH_ARGS[@]}" \
	"${DROP_ARGS[@]}" \
	--archive --gzip \
	--nsFrom 'rustplusbot.*' --nsTo "${DATABASE}.*" \
	--quiet < "$ARCHIVE"

echo "==> restored. Verify the counts before trusting it:"
echo "    docker exec -it $CONTAINER mongosh $DATABASE --eval 'db.getCollectionNames().map(c => c + \": \" + db[c].countDocuments())'"
