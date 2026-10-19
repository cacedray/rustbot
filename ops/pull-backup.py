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
    python ops/pull-backup.py                        # PROD (the cloud VPS)
    python ops/pull-backup.py --stack dev            # the home box
    python ops/pull-backup.py --out D:/backups

Environment:
    RUSTBOT_BACKUP_DIR      where archives land locally
    RUSTBOT_SSH_HOST / RUSTBOT_SSH_PORT / RUSTBOT_SSH_USER / RUSTBOT_SSH_KEY
        Override the target. Requires --force, because overriding the host is
        exactly how this script spent weeks dumping the wrong machine (below).

WHICH MACHINE — read this before trusting an old archive
--------------------------------------------------------
Until 2026-07-29 the SSH target was NOT part of the stack definition. It came
from environment defaults pointing at the home box, while `--stack prod` only
selected a container name and a directory — and those are IDENTICAL on both
machines. So `python ops/pull-backup.py` connected to the home box, dumped the
DEV database, and wrote it out as `rustplus-prod-<stamp>.tar.gz`. Nothing in the
archive recorded where it came from, so the file was indistinguishable from a
real prod backup. Every `rustplus-prod-*` archive from before that date is a
DEV dump. It mattered little only because the two databases were near-identical
copies; the moment testers create data it is silently wrong.

The target now lives in the stack table, and every archive carries a
`source.json` naming the host, peer IP and container it actually came from.
"""
import argparse
import hashlib
import json
import os
import sys

try:
    import paramiko
except ImportError:                                     # pragma: no cover
    sys.exit("paramiko is required:  pip install paramiko")

# A stack is a MACHINE plus what to dump on it.
#
# Since 2026-08-14 prod lives on the hetzner VPS again (203.0.113.10) and dev
# stays on the home server. The home box held a stopped copy of the old prod
# project under the same container names until 2026-10-14; the compose-project
# check below is what stops a mis-pointed entry from dumping the wrong stack,
# so keep `container`, `dir` and `project` explicit per stack.
#
# The `test` stack is gone — its containers and network were removed 2026-07-28.
# An entry for a stack that does not exist is not harmless: it would dump nothing
# and still produce a plausibly-named archive.
STACKS = {
    "prod": {
        "host": "203.0.113.10",              # hetzner VPS, `ssh rustbot`
        "port": 22,
        "user": "rustbot",
        "key": "~/.ssh/rustbot-cloud",
        "container": "mongodb",            # prod keeps the canonical names
        "dir": "/opt/stack/rustplus-prod",
        "project": "rustplus-prod",
        # Lands in the filename so a directory listing is unambiguous:
        # rustplus-prod-vps-20260815T191200Z.tar.gz
        "file_label": "vps",
    },
    "dev": {
        "host": "home",
        "port": 22,
        "user": "rustbot",
        "key": "~/.ssh/homeserver",
        "container": "dev-mongodb",        # dev moved aside to dev-* (see the compose file)
        "dir": "/opt/stack/rustplus-mono",
        "project": "rustplus-mono",
        "file_label": "home",
    },
}

MIN_ARCHIVE_BYTES = 4096        # anything smaller is a failed dump wearing a filename


def prune(out_dir: str, stack: str, keep: int) -> list:
    """Delete all but the newest `keep` archives for THIS stack. Returns what went.

    Scoped to the stack's own prefix on purpose: dev and prod archives share a
    directory, and a retention rule that let one evict the other would quietly
    delete the copies that matter while the loud, frequent job looked healthy.

    The timestamp is YYYYmmddTHHMMSSZ, which sorts lexically as chronologically,
    so a plain sort is the age order — no stat() and no clock involved.
    """
    prefix, ext = f"rustplus-{stack}-", ".tar.gz"
    archives = sorted(f for f in os.listdir(out_dir)
                      if f.startswith(prefix) and f.endswith(ext))
    removed = []
    for stale in archives[:-keep] if keep > 0 else []:
        for suffix in (ext, ".sha256"):
            path = os.path.join(out_dir, stale[:-len(ext)] + suffix)
            if os.path.exists(path):
                os.remove(path)
        removed.append(stale)
    return removed


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--stack", choices=sorted(STACKS), default="prod")
    ap.add_argument("--out", default=os.environ.get(
        "RUSTBOT_BACKUP_DIR", os.path.expanduser("~/rustplus-backups")))
    ap.add_argument("--keep-remote", action="store_true",
                    help="leave the tar on the server as well (default: removed)")
    ap.add_argument("--force", action="store_true",
                    help="allow RUSTBOT_SSH_* to point somewhere other than the stack's own host")
    ap.add_argument("--keep", type=int, default=0, metavar="N",
                    help="after a successful pull, delete all but the newest N archives "
                         "for THIS stack (0 = keep everything)")
    args = ap.parse_args()

    stack = STACKS[args.stack]
    container, stack_dir = stack["container"], stack["dir"]
    project = stack["project"]

    host = os.environ.get("RUSTBOT_SSH_HOST", stack["host"])
    port = int(os.environ.get("RUSTBOT_SSH_PORT", stack["port"]))
    user = os.environ.get("RUSTBOT_SSH_USER", stack["user"])
    key = os.path.expanduser(os.environ.get("RUSTBOT_SSH_KEY", stack["key"]))

    # The environment may still override the target, but never quietly. Pointing
    # `--stack prod` at another machine is the exact mistake that produced weeks
    # of dev databases wearing prod filenames.
    if host != stack["host"] and not args.force:
        raise SystemExit(
            f"RUSTBOT_SSH_HOST={host} but stack '{args.stack}' lives on {stack['host']}.\n"
            f"That mismatch is how this script used to dump the wrong machine under the\n"
            f"right filename. Re-run with --force if you genuinely mean it.")

    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(host, port=port, username=user, key_filename=key,
                   look_for_keys=False, allow_agent=False, timeout=20)
    peer_ip = client.get_transport().getpeername()[0]
    print(f"== {args.stack}: {user}@{host}:{port} (peer {peer_ip})")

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
    label = stack.get("file_label", args.stack)
    work = f"/tmp/rustbot-backup-{args.stack}-{stamp}"
    name = f"rustplus-{args.stack}-{label}-{stamp}"
    print(f"== {args.stack} ({label}) @ {stamp}")

    # Refuse to dump a machine that is not running the stack it claims to be.
    # Cheap, and it catches a wrong host that somehow got past the check above.
    if not run(f"docker inspect -f ok {container} 2>/dev/null || true", check=False):
        raise SystemExit(
            f"no container named '{container}' on {host} — this is not the "
            f"'{args.stack}' stack. Refusing to write an archive that would claim it is.")

    # And that the container belongs to the compose project we think it does.
    # Since both stacks share a host, the name is the ONLY separation left, and a
    # name is exactly the thing a hurried compose edit can move between projects.
    # A mislabelled archive is worse than no archive: it is trusted at restore time.
    found = run(f"docker inspect -f '{{{{index .Config.Labels "
                f"\"com.docker.compose.project\"}}}}' {container}", check=False)
    if found != project:
        raise SystemExit(
            f"container '{container}' belongs to compose project '{found}', not "
            f"'{project}'. Both stacks run on this box now, so that mismatch means "
            f"the '{args.stack}' archive would hold the other stack's database.")

    run(f"rm -rf {work} && mkdir -p {work}/mongo {work}/env")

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
    # check=False: the cloud box deploys published images and holds NO git
    # checkout, so this fails there by design. It used to be fatal, which means
    # the prod path would have aborted here — after a perfectly good dump — the
    # first time anyone pointed this script at the machine it was written for.
    # Falls back to the image tags, which is the equivalent answer for a
    # pull-based deploy.
    # Both stacks share a host, so an unfiltered `docker ps` would record the
    # OTHER stack's images beside this one's and leave the archive unable to say
    # which version it is a backup of. Scope everything to the compose project.
    only = f"--filter label=com.docker.compose.project={project}"
    run(f"cd {stack_dir} && git rev-parse HEAD > {work}/deployed-commit.txt 2>/dev/null && "
        f"git status --porcelain >> {work}/deployed-commit.txt "
        f"|| docker ps {only} --format '{{{{.Image}}}}' | sort -u > {work}/deployed-commit.txt",
        check=False)
    run(f"docker ps {only} --format '{{{{.Names}}}}\t{{{{.Image}}}}\t{{{{.Status}}}}' "
        f"> {work}/containers.txt")
    # --- 3b. provenance ------------------------------------------------------
    # So an archive can always answer "which machine did this come from" on its
    # own. The old ones cannot, which is why every pre-2026-07-29 rustplus-prod-*
    # file has to be assumed to be a dev dump rather than checked.
    remote_host = run("hostname", check=False)
    source = {
        "stack": args.stack,
        "ssh": f"{user}@{host}:{port}",
        "peer_ip": peer_ip,
        "remote_hostname": remote_host,
        "container": container,
        "stack_dir": stack_dir,
        "compose_project": project,
        "taken_utc": stamp,
        "forced_host_override": host != stack["host"],
    }
    with sftp.open(f"{work}/source.json", "w") as fh:
        fh.write(json.dumps(source, indent=2) + "\n")
    print(f"== source: {remote_host} ({peer_ip}), container {container}")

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

    # 600 on the archive itself, not just the directory it sits in. The remote
    # copy is already chmod 600; the local one held every user's Rust+
    # credentials at the umask default, protected only by the parent directory's
    # mode. That is one `chmod` on a parent away from being world-readable, and
    # on a scheduled job nobody would notice.
    try:
        os.chmod(local_tar, 0o600)
    except OSError:
        pass          # Windows has no meaningful mode here; not worth failing over

    run(f"rm -rf {work}" + ("" if args.keep_remote else f" {remote_tar}"))
    client.close()

    # Pruning happens ONLY after the checksum matched. A scheduled job that
    # deleted history before proving the new copy is good would turn one bad
    # night into the loss of every previous night too.
    #
    # Scoped to this stack's own prefix: dev and prod archives share a directory
    # and must never be able to evict each other.
    if args.keep > 0:
        for stale in prune(args.out, args.stack, args.keep):
            print(f"   pruned {stale}")

    print("\nOK — checksum matches end to end.")
    print(local_tar)
    print("\nThis archive holds every user's Rust+ credentials in plaintext. Treat the")
    print("directory it lives in as you would the database itself.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
