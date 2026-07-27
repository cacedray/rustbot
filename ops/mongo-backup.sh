#!/usr/bin/env bash
# MongoDB backup for the rustplus stacks — PREPARED, NOT YET SCHEDULED.
#
# Status (2026-07-27): this script works and can be run by hand today. What is
# deliberately NOT done yet, and what "backups exist" actually requires:
#   * an OFF-BOX destination (BACKUP_REMOTE below). A dump sitting on the same
#     disk as the database is not a backup — it survives a bad command, not the
#     disk, the box, or the flat.
#   * a schedule (cron/systemd timer).
#   * a RESTORE DRILL. An untested backup is a rumour; ops/mongo-restore.sh
#     exists so the drill is a two-minute job.
# Until those three are done, credential encryption at rest stays blocked on
# purpose: encrypting the only copy of every user's Rust+ credentials, under a
# key stored on the same un-backed-up box, trades a confidentiality risk for a
# total-loss one.
#
# Usage:
#   ./ops/mongo-backup.sh                     # prod stack, defaults below
#   CONTAINER=test-mongodb OUT_DIR=/srv/backups/test ./ops/mongo-backup.sh
#
# Environment:
#   CONTAINER       mongo container name           (default: mongodb)
#   DATABASE        database to dump               (default: rustplusbot)
#   OUT_DIR         where archives are written     (default: /srv/backups/rustplusbot)
#   KEEP_DAYS       local retention in days        (default: 14)
#   MONGO_APP_USER / MONGO_APP_PASSWORD           (required once --auth is on)
#   BACKUP_REMOTE   optional rsync/rclone target, e.g. user@host:/backups
#                   or rclone remote "b2:rustbot-backups" (auto-detected by ":" form)
set -euo pipefail

CONTAINER="${CONTAINER:-mongodb}"
DATABASE="${DATABASE:-rustplusbot}"
OUT_DIR="${OUT_DIR:-/srv/backups/rustplusbot}"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="$OUT_DIR/${DATABASE}-${STAMP}.archive.gz"

mkdir -p "$OUT_DIR"

AUTH_ARGS=()
if [ -n "${MONGO_APP_USER:-}" ]; then
	AUTH_ARGS=(-u "$MONGO_APP_USER" -p "${MONGO_APP_PASSWORD:?MONGO_APP_PASSWORD required with MONGO_APP_USER}" --authenticationDatabase "$DATABASE")
fi

echo "==> dumping $DATABASE from $CONTAINER"
# --archive to STDOUT: nothing is written inside the container, so the backup
# never competes with the database for its own disk. --gzip on the mongodump
# side (not a pipe through gzip) so the archive is a single self-describing file
# that mongorestore reads back with --gzip --archive.
docker exec "$CONTAINER" mongodump \
	--db "$DATABASE" \
	"${AUTH_ARGS[@]}" \
	--archive --gzip \
	--quiet > "$ARCHIVE.part"

mv "$ARCHIVE.part" "$ARCHIVE"   # only a COMPLETE dump ever carries the real name
chmod 600 "$ARCHIVE"            # it contains every user's Rust+ credentials

SIZE="$(du -h "$ARCHIVE" | cut -f1)"
echo "==> wrote $ARCHIVE ($SIZE)"

# A zero-length or absurdly small archive means mongodump failed while still
# exiting 0 (it has done that when a connection drops mid-stream). Catch it here
# rather than discovering it during a restore.
MIN_BYTES="${MIN_BYTES:-1024}"
ACTUAL_BYTES="$(stat -c %s "$ARCHIVE")"
if [ "$ACTUAL_BYTES" -lt "$MIN_BYTES" ]; then
	echo "!! archive is only ${ACTUAL_BYTES}B - treating as a FAILED backup" >&2
	exit 1
fi

if [ -n "${BACKUP_REMOTE:-}" ]; then
	echo "==> copying off-box to $BACKUP_REMOTE"
	if command -v rclone >/dev/null && [[ "$BACKUP_REMOTE" != *"@"* ]]; then
		rclone copy "$ARCHIVE" "$BACKUP_REMOTE"
	else
		rsync -a "$ARCHIVE" "$BACKUP_REMOTE/"
	fi
else
	echo "!! BACKUP_REMOTE is unset - this copy is on the SAME BOX as the database."
	echo "!! That is not yet a backup."
fi

echo "==> pruning local archives older than ${KEEP_DAYS}d"
find "$OUT_DIR" -name "${DATABASE}-*.archive.gz" -mtime "+${KEEP_DAYS}" -print -delete

echo "==> done"
