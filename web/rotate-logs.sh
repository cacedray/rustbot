#!/bin/sh
# Size-capped rotation for the logs nginx mirrors onto the web_logs volume
# (the admin console viewer's "web" tab). Keeps one rotated generation per
# file; `nginx -s reopen` makes the master re-open the renamed files, which is
# the part plain truncation gets wrong — an open fd keeps writing at its old
# offset and the file turns sparse.
#
# Runs from /docker-entrypoint.d, which the official nginx image executes
# BEFORE nginx starts — so the loop is backgrounded and the script exits 0.
LOG_DIR=/var/log/rustweb
MAX_BYTES=10485760 # 10 MB per file; 2 files x 2 generations = 40 MB worst case
mkdir -p "$LOG_DIR"
(
  while :; do
    sleep 3600
    rotated=0
    for f in "$LOG_DIR/access.log" "$LOG_DIR/error.log"; do
      if [ -f "$f" ] && [ "$(wc -c <"$f")" -gt "$MAX_BYTES" ]; then
        mv "$f" "$f.1"
        rotated=1
      fi
    done
    if [ "$rotated" = 1 ]; then
      nginx -s reopen 2>/dev/null
    fi
  done
) &
exit 0
