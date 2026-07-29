#!/usr/bin/env python3
"""Live container-memory status, posted as ONE self-editing Discord message.

Runs ON the box, OUTSIDE Docker, and that placement is the whole point. The box
has no swap, so the failure mode this exists to catch is the OOM killer — and a
monitor living inside the stack it watches is a monitor that dies in the same
incident, taking the evidence with it. It also means nothing in the stack needs
the Docker socket, which is root-equivalent no matter what `:ro` suggests.

Numbers come from cgroup v2, like bench-sample.py and for the same reason: the
kernel's own accounting, no docker client per tick. Docker is shelled out to
exactly once per discovery pass, to map container name -> cgroup directory.

Three memory numbers per container, because they answer different questions:
  now    working set (memory.current - inactive_file) = what `docker stats` says
  peak   memory.peak, the high-water mark since the container started. THIS is
         the sizing number: an average that never exceeded 40% still OOMs if it
         spiked to 101% once, and the spike is invisible to a 30s sampler.
  limit  memory.max, what the OOM killer actually enforces.

Usage:
    export VPS_MONITOR_WEBHOOK_URL='https://discord.com/api/webhooks/...'
    python3 vps-monitor.py                  # loop forever, edit every 30s
    python3 vps-monitor.py --once --dry-run # render to stdout, send nothing

The webhook URL is a credential — anyone holding it can post to that channel. It
is read from the environment or a file, never a command-line argument (argv is
world-readable in /proc), and never logged.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

CG = "/sys/fs/cgroup"

# The compose stack, in the order it is worth reading: the two that actually grow
# first. Anything else running on the box is listed after these, unsorted-by-size,
# because it is context rather than the subject.
STACK = ["rustplusapp", "rustplusbackend", "mongodb", "bmgateway", "rustplusweb"]

# The container a second process would be a copy of (task: make node-bot
# parallelisable). Its limit is what has to fit in what's left.
SCALE_CANDIDATE = "rustplusapp"

# Headroom to leave for the kernel, page cache and the burst of a JVM GC on a box
# with NO swap. Below this, "it fits" stops being true in any useful sense.
RESERVE_MIB = 512

MIB = 2 ** 20


def build_id():
    """Short hash of THIS file, shown in the footer and logged at startup.

    This agent is copied to the box rather than deployed as an image, so nothing
    otherwise records which version is actually running — edit the file in git
    and the VPS happily keeps running last month's copy forever. Comparing this
    against `sha256sum ops/vps-monitor.py | cut -c1-7` answers "is the box on
    current?" in one command. Self-maintaining, unlike a constant someone has to
    remember to bump.
    """
    try:
        with open(os.path.abspath(__file__), "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()[:7]
    except OSError:
        return "unknown"


def read(path, default=""):
    try:
        with open(path) as fh:
            return fh.read()
    except OSError:
        return default


def kv(text):
    """Parse the 'key value' stanza format used by memory.stat / meminfo."""
    out = {}
    for line in text.splitlines():
        parts = line.replace(":", " ").split()
        if len(parts) >= 2:
            try:
                out[parts[0]] = int(parts[1])
            except ValueError:
                out[parts[0]] = parts[1]
    return out


def discover():
    """name -> cgroup directory, for every RUNNING container.

    Re-run every tick, not cached: a restarted container gets a new scope path,
    and a cached one would report the memory of a container that no longer exists
    (or vanish into a stale-path read error) exactly when something is wrong.

    Both cgroup layouts are checked because getting this wrong fails silently —
    an empty table looks identical to "everything is fine".
    """
    try:
        out = subprocess.run(["docker", "ps", "--format", "{{.Names}} {{.ID}}"],
                             capture_output=True, text=True, timeout=30).stdout.split()
    except Exception:
        return {}
    found = {}
    for name, short in zip(out[::2], out[1::2]):
        # systemd driver (Debian's default): system.slice/docker-<64hex>.scope
        slice_dir = f"{CG}/system.slice"
        try:
            hits = [d for d in os.listdir(slice_dir)
                    if d.startswith(f"docker-{short}") and d.endswith(".scope")]
        except OSError:
            hits = []
        if hits:
            found[name] = os.path.join(slice_dir, hits[0])
            continue
        # cgroupfs driver: /sys/fs/cgroup/docker/<64hex>
        try:
            hits = [d for d in os.listdir(f"{CG}/docker") if d.startswith(short)]
        except OSError:
            hits = []
        if hits:
            found[name] = os.path.join(f"{CG}/docker", hits[0])
    return found


def container_stats(name, scope):
    mem = kv(read(f"{scope}/memory.stat"))
    events = kv(read(f"{scope}/memory.events"))
    current = int(read(f"{scope}/memory.current", "0") or 0)
    limit_raw = read(f"{scope}/memory.max", "max").strip()
    return {
        "name": name,
        # inactive_file is reclaimable page cache — counting it would report a
        # container that has merely READ a lot of disk as near its limit.
        "now": (current - mem.get("inactive_file", 0)) / MIB,
        "peak": int(read(f"{scope}/memory.peak", "0") or 0) / MIB,
        "limit": None if limit_raw == "max" else int(limit_raw) / MIB,
        "oom": events.get("oom_kill", 0),
        # memory.events "max" = times the limit was hit and reclaim was forced.
        # Non-zero without an oom_kill means it is being squeezed, not killed —
        # the warning that precedes the thing everyone notices.
        "at_limit": events.get("max", 0),
        "pids": int(read(f"{scope}/pids.current", "0").strip() or 0),
    }


def host_stats():
    mi = kv(read("/proc/meminfo"))
    total = mi.get("MemTotal", 0) / 1024
    avail = mi.get("MemAvailable", 0) / 1024
    swap = mi.get("SwapTotal", 0) / 1024
    # PSI: share of the last 10s in which SOMETHING was stalled waiting on memory.
    # Rises before free memory looks alarming, so it is the early signal.
    psi = 0.0
    for line in read(f"{CG}/memory.pressure").splitlines():
        if line.startswith("some"):
            for part in line.split():
                if part.startswith("avg10="):
                    psi = float(part.split("=")[1])
    return {"total": total, "avail": avail, "swap": swap, "psi": psi,
            "ncpu": os.cpu_count() or 0, "load": os.getloadavg()[0]}


def bar(pct, width=10):
    filled = max(0, min(width, round(pct / 100 * width)))
    return "█" * filled + "░" * (width - filled)


def fmt_mib(v):
    return f"{v/1024:.1f}G" if v >= 1024 else f"{v:.0f}M"


def render(containers, host, interval):
    """The message body. Fixed-width inside a code block so the columns line up
    on a phone, which is where this actually gets read."""
    found = {c["name"]: c for c in containers}
    # A stack container that is DOWN gets a row saying so. Dropping it would make
    # "the bot is not running" look exactly like "I only list what I found",
    # which is the one thing a status board must never do.
    known = [found.get(n, {"name": n, "down": True}) for n in STACK]
    other = sorted([c for c in containers if c["name"] not in STACK],
                   key=lambda c: -c["now"])
    rows = known + other

    width = max([len(c["name"]) for c in rows] + [9])

    def row(name, now, peak, limit, usage):
        return f"{name.ljust(width)}  {now:>4}  {peak:>4}  {limit:>5}  {usage}"

    lines = [row("CONTAINER", "NOW", "PEAK", "LIMIT", "USE")]
    for c in known + ([{"sep": True}] if other else []) + other:
        if c.get("sep"):
            lines.append("")
            continue
        if c.get("down"):
            lines.append(row(c["name"], "—", "—", "—", "DOWN"))
        elif c["limit"]:
            pct = c["now"] / c["limit"] * 100
            lines.append(row(c["name"], fmt_mib(c["now"]), fmt_mib(c["peak"]),
                             fmt_mib(c["limit"]), f"{bar(pct)} {pct:3.0f}%"))
        else:
            lines.append(row(c["name"], fmt_mib(c["now"]), fmt_mib(c["peak"]),
                             "—", "(no limit)"))
    table = "\n".join(lines)
    rows = [c for c in rows if not c.get("down")]

    used = host["total"] - host["avail"]
    swap_note = "no swap" if host["swap"] == 0 else f"{fmt_mib(host['swap'])} swap"
    head = (f"**HOST** · {fmt_mib(host['avail'])} of {fmt_mib(host['total'])} available · "
            f"{swap_note} · load {host['load']:.2f} on {host['ncpu']} cores\n"
            f"memory pressure (10s): **{host['psi']:.2f}%**")

    # The question this message exists to answer.
    cand = next((c for c in rows if c["name"] == SCALE_CANDIDATE), None)
    if cand and cand["limit"]:
        after = host["avail"] - cand["limit"]
        head_room = f"Room for a 2nd `{SCALE_CANDIDATE}` ({fmt_mib(cand['limit'])}):"
        if after >= RESERVE_MIB:
            room = f"{head_room} **yes** — would leave {fmt_mib(after)} free"
        elif after >= 0:
            room = (f"{head_room} **tight** — would leave only {fmt_mib(after)}, "
                    f"inside the {RESERVE_MIB}M reserve")
        else:
            room = f"{head_room} **no** — short by {fmt_mib(-after)}"
    else:
        room = f"`{SCALE_CANDIDATE}` is not running — no sizing verdict"

    trouble = []
    for c in rows:
        if c["oom"]:
            trouble.append(f"☠ **{c['name']}: {c['oom']} OOM kill(s)** since it started")
        elif c["at_limit"]:
            trouble.append(f"⚠ `{c['name']}` hit its limit {c['at_limit']}× (reclaimed, not killed)")
    if not rows:
        trouble.append("⚠ **no containers discovered** — cgroup layout or docker access changed")

    body = f"{head}\n\n```\n{table}\n```\n{room}"
    if trouble:
        body += "\n" + "\n".join(trouble)
    return body, worst_colour(rows, host)


def worst_colour(rows, host):
    """Green / amber / red, so the channel list itself carries the state.

    Deliberately answers "is the box in trouble", NOT "can it take another
    container" — those are different questions and only the first is an alarm.
    A host with everything comfortably inside its limits is green even when
    there is no room to scale; that case is what the sizing verdict is for.

    Host headroom gets its own amber band because there is no swap here: once
    MemAvailable is gone the kernel has nothing to fall back on, so the warning
    has to arrive well before the number looks dramatic.
    """
    # Discovery returning nothing is RED, not green: it means this board has no
    # visibility at all into the thing that can OOM. "Everything is fine" and "I
    # cannot see anything" must never render the same, and green-with-a-warning
    # is how a blind monitor gets ignored for a week.
    if not rows or any(c["oom"] for c in rows) or host["avail"] < RESERVE_MIB:
        return 0xC9412B
    worst = max((c["now"] / c["limit"] * 100 for c in rows if c["limit"]), default=0)
    if (worst >= 85 or host["psi"] >= 5 or any(c["at_limit"] for c in rows)
            or host["avail"] < 2 * RESERVE_MIB):
        return 0xC98A2B
    return 0x7AA860


# ── Discord ─────────────────────────────────────────────────────────────────

def send(url, payload, message_id=None):
    """POST a new message or PATCH the existing one. Returns the message id.

    Editing one message rather than posting a new one every 30s is the difference
    between a status board and 2,880 messages a day.
    """
    target = f"{url}/messages/{message_id}" if message_id else f"{url}?wait=true"
    req = urllib.request.Request(
        target, data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "rustbot-vps-monitor/1.0"},
        method="PATCH" if message_id else "POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read() or "{}").get("id", message_id)


def publish(url, body, colour, state, state_path, interval):
    # footer + timestamp rather than a markdown subtext line: Discord renders the
    # footer small and localises the timestamp to each reader's clock, and a
    # stale board is only obvious if the "as of" is impossible to miss.
    payload = {"embeds": [{
        "title": "Production VPS — live",
        "description": body,
        "color": colour,
        "footer": {"text": f"refreshes every {interval}s · agent {build_id()}"},
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }]}
    mid = state.get("message_id")
    try:
        new_id = send(url, payload, mid)
    except urllib.error.HTTPError as e:
        if e.code == 404 and mid:
            # Somebody deleted the message. Post a fresh one rather than
            # spending the rest of the process's life 404ing every 30s.
            new_id = send(url, payload)
        elif e.code == 429:
            retry = json.loads(e.read() or "{}").get("retry_after", 5)
            time.sleep(min(float(retry), 60))
            return
        else:
            raise
    if new_id and new_id != mid:
        state["message_id"] = new_id
        tmp = f"{state_path}.tmp"
        with open(tmp, "w") as fh:
            json.dump(state, fh)
        os.replace(tmp, state_path)


def tick(args, url, state):
    rows = [container_stats(n, s) for n, s in discover().items()]
    body, colour = render(rows, host_stats(), args.interval)
    if args.dry_run:
        print(body)
        print(f"[colour #{colour:06X}]")
        return
    publish(url, body, colour, state, args.state, args.interval)


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--interval", type=int, default=30, help="seconds between edits")
    ap.add_argument("--once", action="store_true", help="one sample, then exit")
    ap.add_argument("--dry-run", action="store_true", help="print instead of posting")
    ap.add_argument("--webhook-file", help="file containing the webhook URL")
    ap.add_argument("--state", default=os.path.expanduser("~/.rustbot-vps-monitor.json"),
                    help="where the edited message's id is remembered")
    args = ap.parse_args()

    url = os.environ.get("VPS_MONITOR_WEBHOOK_URL", "").strip()
    if args.webhook_file:
        # Accepts a bare URL OR an EnvironmentFile-style KEY=VALUE line, so one
        # file serves both installs: systemd's EnvironmentFile= requires
        # KEY=VALUE, while cron (the only option on a box with no sudo and no
        # linger) has to be pointed at the file directly.
        url = ""
        for line in read(args.webhook_file).splitlines():
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            _, sep, rest = line.partition("VPS_MONITOR_WEBHOOK_URL=")
            url = (rest if sep else line).strip()
            break
    if not url and not args.dry_run:
        sys.exit("VPS_MONITOR_WEBHOOK_URL is not set (or use --webhook-file / --dry-run)")

    state = {}
    try:
        with open(args.state) as fh:
            state = json.load(fh)
    except (OSError, ValueError):
        pass

    print(f"vps-monitor {build_id()} starting, interval {args.interval}s",
          file=sys.stderr, flush=True)

    while True:
        try:
            tick(args, url, state)
        except Exception as e:
            # A monitor that exits on the first bad tick is worse than no monitor:
            # it stops silently and the channel keeps showing the last good sample
            # as though it were current. Complain to stderr (journald) and carry on.
            print(f"tick failed: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        if args.once:
            return
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
