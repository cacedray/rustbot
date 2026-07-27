#!/usr/bin/env python3
"""Pull a verified copy of a live stack down to the machine you run this FROM.

This is the workstation half of the backup story. `ops/mongo-backup.sh` runs ON the
server and writes next to the database, which protects against a bad command and
nothing else. This script produces the same archive but ends with it on a different
physical machine, which is the property that actually makes it a backup.

What it does, in order:

  1. `mongodump --archive --gzip` of EVERY database in the container, streamed to the
     server's /tmp — never written inside the container, so the dump does not compete
     with the database for its own disk.
  2. A document census (per database, per collection) taken at dump time. Counts are
     what a restore drill compares against; without them a drill can only prove that
     mongorestore did not error.
  3. The stack's `.env` files. A dump is not restorable without the secrets that the
     application reads it with, and they exist nowhere else.
  4. Everything into one tar, sha256'd on the server, transferred by SFTP, and the
     checksum recomputed locally. A truncated transfer therefore cannot pass silently.

The archive contains every user's Rust+ credentials IN PLAINTEXT. Wherever this lands
is as sensitive as the database itself.

Usage:
    python ops/pull-backup.py                        # prod stack
    python ops/pull-backup.py --stack test           # test stack
    python ops/pull-backup.py --out D:/backups

Environment (all optional, defaults suit the current home server):
    RUSTBOT_SSH_HOST / RUSTBOT_SSH_PORT / RUSTBOT_SSH_USER / RUSTBOT_SSH_KEY
    RUSTBOT_BACKUP_DIR      where archives land locally
"""
import argparse
import hashlib
import os
import sys

try:
    import paramiko
except ImportError:                                     # pragma: no cover
    sys.exit("paramiko is required:  pip install paramiko")

STACKS = {
    # stack name -> (mongo container, stack directory on the server, feed_state volume)
    "prod": ("mongodb", "/opt/stack/rustplus-mono", "rustplus-mono_feed_state"),
    "test": ("test-mongodb", "/opt/stack/rustplus-test", "rustplus-test_feed_state"),
}

MIN_ARCHIVE_BYTES = 4096        # anything smaller is a failed dump wearing a filename


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stack", choices=sorted(STACKS), default="prod")
    ap.add_argument("--out", default=os.environ.get(
        "RUSTBOT_BACKUP_DIR", os.path.expanduser("~/rustplus-backups")))
    ap.add_argument("--keep-remote", action="store_true",
                    help="leave the tar on the server as well (default: removed)")
    args = ap.parse_args()

    container, stack_dir, feed_volume = STACKS[args.stack]

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(
        os.environ.get("RUSTBOT_SSH_HOST", "home"),
        port=int(os.environ.get("RUSTBOT_SSH_PORT", "22")),
        username=os.environ.get("RUSTBOT_SSH_USER", "rustbot"),
        key_filename=os.path.expanduser(
            os.environ.get("RUSTBOT_SSH_KEY", "~/.ssh/homeserver")),
        look_for_keys=False, allow_agent=False, timeout=20,
    )

    def run(cmd: str, timeout: int = 900, check: bool = True) -> str:
        _, out_f, err_f = client.exec_command(cmd, timeout=timeout)
        out = out_f.read().decode(errors="replace")
        err = err_f.read().decode(errors="replace")
        rc = out_f.channel.recv_exit_status()
        if err.strip():
            print(f"[stderr] {err.strip()[:2000]}")
        if check and rc != 0:
            print(out)
            raise SystemExit(f"failed (rc={rc}): {cmd}")
        return out.strip()

    stamp = run("date -u +%Y%m%dT%H%M%SZ")
    work = f"/tmp/rustbot-backup-{args.stack}-{stamp}"
    name = f"rustplus-{args.stack}-{stamp}"
    print(f"== {args.stack} @ {stamp}")

    run(f"rm -rf {work} && mkdir -p {work}/mongo {work}/env {work}/volumes")

    # --- 1. the dump ---------------------------------------------------------
    # Credentials are read from the stack's own .env, so this keeps working after
    # Mongo --auth lands without the caller having to know the password.
    print("== mongodump (all databases)")
    run(f"set -a; . {stack_dir}/.env 2>/dev/null; set +a; "
        f'AUTH=""; [ -n "${{MONGO_ROOT_USER:-}}" ] && '
        f'AUTH="-u $MONGO_ROOT_USER -p $MONGO_ROOT_PASSWORD --authenticationDatabase admin"; '
        f"docker exec {container} sh -c \"mongodump $AUTH --archive --gzip --quiet\" "
        f"> {work}/mongo/all-databases.archive.gz")

    size = int(run(f"stat -c %s {work}/mongo/all-databases.archive.gz"))
    print(f"   archive: {size:,} bytes")
    if size < MIN_ARCHIVE_BYTES:
        raise SystemExit("archive is implausibly small — refusing to call this a backup")

    # --- 2. the census -------------------------------------------------------
    census = run(
        f"set -a; . {stack_dir}/.env 2>/dev/null; set +a; "
        f'AUTH=""; [ -n "${{MONGO_ROOT_USER:-}}" ] && '
        f'AUTH="-u $MONGO_ROOT_USER -p $MONGO_ROOT_PASSWORD --authenticationDatabase admin"; '
        f"docker exec {container} sh -c \"mongosh $AUTH --quiet --eval '"
        "const out={};"
        "db.adminCommand({listDatabases:1}).databases.forEach(function(d){"
        # Mongo's own databases, none of which hold anything of ours. `config`
        # has to be skipped explicitly since --auth: not even root may aggregate
        # config.system.sessions, and that one refusal used to abort the whole
        # backup after a perfectly good dump.
        '  if(d.name===\\\"local\\\"||d.name===\\\"config\\\"||d.name===\\\"admin\\\")return;'
        "  const x=db.getSiblingDB(d.name);const m={};"
        "  x.getCollectionNames().forEach(function(c){"
        # One uncountable collection must degrade to a marked entry, never take
        # the census — and with it the backup — down with it.
        "    try{m[c]=x.getCollection(c).countDocuments({})}"
        '    catch(e){m[c]=\\\"uncountable\\\"}});'
        "  out[d.name]=m;});"
        "print(JSON.stringify(out,null,2))'\"")
    print("== document census\n" + census)
    sftp = client.open_sftp()
    with sftp.open(f"{work}/mongo/document-census.json", "w") as fh:
        fh.write(census + "\n")

    # --- 3. the things a restore also needs ----------------------------------
    print("== env, deployed commit, container state")
    run(f"cp -a {stack_dir}/.env {work}/env/{args.stack}.env")
    run(f"for f in {stack_dir}/.env.bak-*; do [ -e \"$f\" ] && "
        f"cp -a \"$f\" {work}/env/{args.stack}.$(basename $f); done", check=False)
    run(f"cd {stack_dir} && git rev-parse HEAD > {work}/deployed-commit.txt && "
        f"git status --porcelain >> {work}/deployed-commit.txt")
    run(f"docker ps --format '{{{{.Names}}}}\t{{{{.Image}}}}\t{{{{.Status}}}}' "
        f"> {work}/containers.txt")
    run(f"docker run --rm -v {feed_volume}:/data -v {work}/volumes:/out alpine "
        f"tar czf /out/feed_state.tar.gz -C /data . 2>/dev/null || true",
        timeout=300, check=False)

    # --- 4. pack, checksum, transfer ----------------------------------------
    print("== packing")
    remote_tar = f"/tmp/{name}.tar.gz"
    run(f"tar czf {remote_tar} -C {work} . && chmod 600 {remote_tar}")
    total = int(run(f"stat -c %s {remote_tar}"))
    remote_sha = run(f"sha256sum {remote_tar}").split()[0]
    print(f"   {total:,} bytes  sha256={remote_sha[:16]}…")

    os.makedirs(args.out, exist_ok=True)
    local_tar = os.path.join(args.out, f"{name}.tar.gz")
    print(f"== transferring to {local_tar}")
    sftp.get(remote_tar, local_tar)
    sftp.close()

    digest = hashlib.sha256()
    with open(local_tar, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != remote_sha or os.path.getsize(local_tar) != total:
        raise SystemExit("CHECKSUM MISMATCH — the transferred copy is not trustworthy")

    with open(os.path.join(args.out, f"{name}.sha256"), "w") as fh:
        fh.write(f"{remote_sha}  {name}.tar.gz\n")

    run(f"rm -rf {work}" + ("" if args.keep_remote else f" {remote_tar}"))
    client.close()

    print("\nOK — checksum matches end to end.")
    print(local_tar)
    print("\nThis archive holds every user's Rust+ credentials in plaintext. Treat the")
    print("directory it lives in as you would the database itself.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
