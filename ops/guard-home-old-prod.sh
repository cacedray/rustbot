#!/bin/sh
# Stop the home-box rollback copy of old prod if it is running.
#
# Live prod is the Hetzner VPS and uses the SAME canonical container names
# (rustplusapp, rustplusbackend, …). This script must never run there — it
# would SIGTERM real users' bots. Two independent gates:
#   1. hostname -s is exactly "home"
#   2. a `dev-rustplusapp` container exists (the VPS has none)
#
# Why this exists: those rollback containers were `restart: always`. The home
# box rebooted 2026-08-15 and they came back beside VPS prod, double-connecting
# every Rust+ bot and fighting Google MCS for every FCM androidId (sockets
# dying every 60s). `docker update --restart=no` is the first pin; this cron
# is the one that still works if someone `compose up`s the old project dir.
#
# Install (home box, rustbot crontab).
# Quiet on the healthy path — only logs when it actually stops something.

set -eu

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*"; }

HOST=$(hostname -s)
if [ "$HOST" != "home" ]; then
	log "refusing to run on host=$HOST (only hostname 'home' is allowed)"
	exit 1
fi

if ! docker inspect dev-rustplusapp >/dev/null 2>&1; then
	log "refusing: no dev-rustplusapp on this host"
	exit 1
fi

# mongodb is the rollback database. It does not dial Rust+, FCM, or BM; leave
# it. A reboot with restart=no will keep it down too once that pin is set.
ZOMBIES="rustplusapp rustplusbackend rustplusweb bmgateway rustplusmgr rustpluscommunity"

for name in $ZOMBIES; do
	if ! docker inspect "$name" >/dev/null 2>&1; then
		continue
	fi
	running=$(docker inspect -f '{{.State.Running}}' "$name")
	policy=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$name")
	if [ "$policy" != "no" ]; then
		docker update --restart=no "$name" >/dev/null
		log "set restart=no on $name (was $policy)"
	fi
	if [ "$running" = "true" ]; then
		docker stop "$name" >/dev/null
		log "STOPPED $name - home rollback copy must not run beside VPS prod"
	fi
done
