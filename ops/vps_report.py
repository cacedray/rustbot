#!/usr/bin/env python3
"""Daily VPS report for #vps-status: average and peak usage, and uptime, per day.

Two modes, each run by its own systemd timer on the prod VPS:

    sample   every minute. Appends one JSON line to <data>/YYYY-MM-DD.jsonl.
    report   once a day, just after midnight UTC. Summarises YESTERDAY and posts
             one Discord message. Never posts the same day twice.

    python3 vps_report.py sample
    python3 vps_report.py report                      # yesterday, posts
    python3 vps_report.py report --day 2026-10-18 --dry-run

Runs on the host, outside Docker: a sampler living inside the stack it measures
stops recording exactly when the stack goes down, and the gap would read as
nothing rather than as downtime. Here a missing minute IS the record: if the box
was off, there is no sample, and the report counts that minute as down.

Numbers come from /proc and cgroup v2 (the kernel's own accounting), with one
`docker ps` per sample to map container names to cgroup directories.

The webhook URL is a credential (anyone holding it can post to the channel), so
it is read from the environment or a file, never argv, and never logged.
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

CG = "/sys/fs/cgroup"
MIB = 2 ** 20

# A minute counts as "Rustbot up" only when the backend reports UP, the web
# container answers, and every one of these is running. Bots, dashboard, the
# public tunnel: the things a user notices when they are gone.
CORE = ["rustplusapp", "rustplusbackend", "rustplusweb", "mongodb", "cloudflared"]

# Listed in the report in this order; anything else running is left out.
SHOWN = ["rustplusapp", "rustplusbackend", "mongodb", "rustplusweb", "bmgateway",
         "rustplusmgr", "rustpluscommunity"]

HEALTH_URL = "http://127.0.0.1:8080/actuator/health"
WEB_URL = "http://127.0.0.1:5173/"

# Two samples further apart than this do not make a CPU reading: the box was
# off or the timer stalled, and a delta across the gap is an average of nothing.
MAX_CPU_GAP_S = 180

KEEP_DAYS = 35


# ── sampling ────────────────────────────────────────────────────────────────

def read(path, default=""):
    try:
        with open(path) as fh:
            return fh.read()
    except OSError:
        return default


def kv(text):
    out = {}
    for line in text.splitlines():
        parts = line.replace(":", " ").split()
        if len(parts) >= 2:
            try:
                out[parts[0]] = int(parts[1])
            except ValueError:
                pass
    return out


def cpu_times():
    """(total, idle) jiffies from the first line of /proc/stat."""
    fields = [int(x) for x in read("/proc/stat").splitlines()[0].split()[1:]]
    idle = fields[3] + (fields[4] if len(fields) > 4 else 0)  # idle + iowait
    return sum(fields[:8]), idle


def discover():
    """name -> cgroup directory for every running container."""
    try:
        out = subprocess.run(["docker", "ps", "--format", "{{.Names}} {{.ID}}"],
                             capture_output=True, text=True, timeout=30).stdout.split()
    except Exception:
        return {}
    found = {}
    for name, short in zip(out[::2], out[1::2]):
        for parent, prefix in ((f"{CG}/system.slice", f"docker-{short}"),
                               (f"{CG}/docker", short)):
            try:
                hit = next((d for d in os.listdir(parent) if d.startswith(prefix)), None)
            except OSError:
                hit = None
            if hit:
                found[name] = os.path.join(parent, hit)
                break
    return found


def http_ok(url, want_up=False):
    try:
        with urllib.request.urlopen(url, timeout=5) as resp:
            if resp.status != 200:
                return False
            if want_up:
                return json.loads(resp.read() or "{}").get("status") == "UP"
            return True
    except Exception:
        return False


def take_sample(state, now):
    """One reading. Mutates `state` with the counters the next CPU delta needs."""
    total, idle = cpu_times()
    prev = state.get("cpu")
    gap = now - prev["t"] if prev else None
    usable = gap is not None and 0 < gap <= MAX_CPU_GAP_S
    cpu = None
    if usable and total > prev["total"]:
        cpu = round(100 * (1 - (idle - prev["idle"]) / (total - prev["total"])), 1)
    state["cpu"] = {"t": now, "total": total, "idle": idle}

    mi = kv(read("/proc/meminfo"))
    mem_total = mi.get("MemTotal", 0) / 1024
    mem_used = mem_total - mi.get("MemAvailable", 0) / 1024

    prev_usec = state.get("usec", {})
    usec = {}
    containers = {}
    for name, scope in discover().items():
        stat = kv(read(f"{scope}/memory.stat"))
        current = int(read(f"{scope}/memory.current", "0").strip() or 0)
        u = kv(read(f"{scope}/cpu.stat")).get("usage_usec", 0)
        usec[name] = u
        cores = None
        if usable and name in prev_usec and u >= prev_usec[name]:
            cores = round((u - prev_usec[name]) / 1e6 / gap, 3)
        containers[name] = {
            # inactive_file is reclaimable page cache, same as `docker stats`.
            "mem": round((current - stat.get("inactive_file", 0)) / MIB),
            "cpu": cores,
        }
    state["usec"] = usec

    missing = [n for n in CORE if n not in containers]
    healthy = http_ok(HEALTH_URL, want_up=True)
    web = http_ok(WEB_URL)
    return {
        "t": int(now),
        "cpu": cpu,
        "mem": round(mem_used),
        "memTotal": round(mem_total),
        "up": not missing and healthy and web,
        "missing": missing + ([] if healthy else ["backend health"]) + ([] if web else ["web"]),
        "c": containers,
    }


# ── the daily summary (pure, tested in vps_report_test.py) ─────────────────

def summarise(samples, day_start, day_end, installed_at=None):
    """Aggregate one UTC day of samples into the numbers the message shows.

    Minutes with no sample count as down for both host and Rustbot: the box was
    off or the sampler was not running, and either way nothing was serving. The
    window starts at `installed_at` on the first day, so a mid-day install does
    not report the hours before it as an outage.
    """
    start = max(day_start, installed_at or day_start)
    window = max(1, (day_end - start) // 60)
    by_minute = {}
    for s in samples:
        if start <= s["t"] < day_end:
            by_minute[(s["t"] - start) // 60] = s
    up_minutes = [m for m, s in by_minute.items() if s.get("up")]

    # Down windows: runs of minutes that were not up, sampled or not.
    down, run = [], None
    up_set = set(up_minutes)
    for m in range(window):
        if m not in up_set:
            run = [m, m] if run is None else [run[0], m]
        elif run is not None:
            down.append(run)
            run = None
    if run is not None:
        down.append(run)
    down = [(start + a * 60, (b - a + 1)) for a, b in down]

    def avg_peak(values):
        vals = [(v, t) for v, t in values if v is not None]
        if not vals:
            return None
        peak = max(vals, key=lambda p: p[0])
        return {"avg": sum(v for v, _ in vals) / len(vals), "peak": peak[0], "at": peak[1]}

    rows = list(by_minute.values())
    containers = {}
    for name in SHOWN:
        mem = avg_peak([(s["c"][name]["mem"], s["t"]) for s in rows if name in s.get("c", {})])
        cpu = avg_peak([(s["c"][name]["cpu"], s["t"]) for s in rows if name in s.get("c", {})])
        if mem:
            containers[name] = {"mem": mem, "cpu": cpu}

    return {
        "window": window,
        "sampled": len(by_minute),
        "upMinutes": len(up_minutes),
        "hostUptime": 100 * len(by_minute) / window,
        "uptime": 100 * len(up_minutes) / window,
        "down": down,
        "cpu": avg_peak([(s.get("cpu"), s["t"]) for s in rows]),
        "mem": avg_peak([(s.get("mem"), s["t"]) for s in rows]),
        "memTotal": max((s.get("memTotal", 0) for s in rows), default=0),
        "containers": containers,
        "start": start,
        "partial": start > day_start,
    }


def hhmm(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%H:%M")


def gib(mib):
    return f"{mib / 1024:.1f}G" if mib >= 1024 else f"{mib:.0f}M"


def render(day, s, ncpu):
    """The Discord embed. Plain ASCII separators: no em dashes in anything a user reads."""
    if s["sampled"] == 0:
        return {"title": f"VPS daily report, {day}",
                "description": "No samples for this day. The box or the sampler was down all day.",
                "color": 0xC9412B}

    lines = []
    up = f"**Uptime** Rustbot {s['uptime']:.2f}% · host {s['hostUptime']:.2f}%"
    if s["partial"]:
        up += f" (from {hhmm(s['start'])} UTC, when sampling began)"
    lines.append(up)
    if s["down"]:
        shown = ", ".join(f"{hhmm(t)} UTC ({n} min)" for t, n in s["down"][:6])
        more = f" and {len(s['down']) - 6} more" if len(s["down"]) > 6 else ""
        lines.append(f"Down: {shown}{more}")
    if s["cpu"]:
        c = s["cpu"]
        lines.append(f"**CPU** avg {c['avg']:.1f}% · peak {c['peak']:.1f}% at {hhmm(c['at'])} "
                     f"({ncpu} cores)")
    if s["mem"]:
        m, total = s["mem"], s["memTotal"]
        pct = (lambda v: f" ({v / total * 100:.0f}%)") if total else (lambda v: "")
        lines.append(f"**RAM** avg {gib(m['avg'])}{pct(m['avg'])} · peak {gib(m['peak'])}"
                     f"{pct(m['peak'])} at {hhmm(m['at'])} of {gib(total)}")

    if s["containers"]:
        width = max(len(n) for n in s["containers"])
        table = [f"{'CONTAINER'.ljust(width)}  {'MEM avg':>7} {'peak':>5}  {'CPU avg':>7} {'peak':>6}"]
        for name, c in s["containers"].items():
            cpu = c["cpu"]
            cpu_txt = (f"{cpu['avg'] * 100:6.1f}% {cpu['peak'] * 100:5.1f}%" if cpu
                       else f"{'-':>7} {'-':>6}")
            table.append(f"{name.ljust(width)}  {gib(c['mem']['avg']):>7} {gib(c['mem']['peak']):>5}"
                         f"  {cpu_txt}")
        lines.append("```\n" + "\n".join(table) + "\n```")
        lines.append("Container CPU is % of one core.")

    worst_mem = (s["mem"]["peak"] / s["memTotal"] * 100) if s["mem"] and s["memTotal"] else 0
    if s["uptime"] < 99 or worst_mem >= 95:
        colour = 0xC9412B
    elif s["uptime"] < 99.9 or worst_mem >= 85:
        colour = 0xC98A2B
    else:
        colour = 0x7AA860
    return {"title": f"VPS daily report, {day}", "description": "\n".join(lines),
            "color": colour, "footer": {"text": f"{s['sampled']} of {s['window']} minutes sampled"}}


# ── io ──────────────────────────────────────────────────────────────────────

def load_state(path):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {}


def save_json(path, obj):
    tmp = f"{path}.tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh)
    os.replace(tmp, path)


def webhook_url(args):
    url = os.environ.get("VPS_MONITOR_WEBHOOK_URL", "").strip()
    if args.webhook_file:
        # A bare URL or a KEY=VALUE line, so one file serves cron and systemd.
        for line in read(args.webhook_file).splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                _, sep, rest = line.partition("VPS_MONITOR_WEBHOOK_URL=")
                url = (rest if sep else line).strip()
                break
    return url


def post(url, embed):
    req = urllib.request.Request(
        f"{url}?wait=true", data=json.dumps({"embeds": [embed]}).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "rustbot-vps-report/1.0"},
        method="POST")
    with urllib.request.urlopen(req, timeout=15) as resp:
        resp.read()


def cmd_sample(args):
    os.makedirs(args.data, exist_ok=True)
    state_path = os.path.join(args.data, "state.json")
    state = load_state(state_path)
    now = time.time()
    state.setdefault("installedAt", int(now))
    sample = take_sample(state, now)
    day = datetime.fromtimestamp(now, timezone.utc).strftime("%Y-%m-%d")
    with open(os.path.join(args.data, f"{day}.jsonl"), "a") as fh:
        fh.write(json.dumps(sample, separators=(",", ":")) + "\n")
    save_json(state_path, state)


def cmd_report(args):
    state_path = os.path.join(args.data, "state.json")
    state = load_state(state_path)
    today = datetime.now(timezone.utc).date()
    day = args.day or (today - timedelta(days=1)).isoformat()
    if not args.dry_run and not args.day and state.get("lastReported") == day:
        print(f"{day} already reported", file=sys.stderr)
        return

    start = int(datetime.fromisoformat(day).replace(tzinfo=timezone.utc).timestamp())
    samples = []
    for line in read(os.path.join(args.data, f"{day}.jsonl")).splitlines():
        try:
            samples.append(json.loads(line))
        except ValueError:
            pass  # a line cut short by a reboot mid-write
    # Capped at now, so a hand-run report on today does not count the rest of
    # the day as an outage.
    end = min(start + 86400, int(time.time()))
    summary = summarise(samples, start, end, state.get("installedAt"))
    embed = render(day, summary, os.cpu_count() or 0)

    if args.dry_run:
        print(json.dumps(embed, indent=1))
        return
    url = webhook_url(args)
    if not url:
        sys.exit("VPS_MONITOR_WEBHOOK_URL is not set (or use --webhook-file / --dry-run)")
    post(url, embed)
    state = load_state(state_path)  # the sampler may have written since
    state["lastReported"] = day
    save_json(state_path, state)

    cutoff = (today - timedelta(days=KEEP_DAYS)).isoformat()
    for name in os.listdir(args.data):
        if name.endswith(".jsonl") and name[:10] < cutoff:
            os.remove(os.path.join(args.data, name))


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("mode", choices=["sample", "report"])
    ap.add_argument("--data", default=os.path.expanduser("~/vps-report"),
                    help="where samples and state live")
    ap.add_argument("--day", help="report this UTC day (YYYY-MM-DD) instead of yesterday")
    ap.add_argument("--dry-run", action="store_true", help="print the report, post nothing")
    ap.add_argument("--webhook-file", help="file holding VPS_MONITOR_WEBHOOK_URL")
    args = ap.parse_args()
    if args.mode == "sample":
        cmd_sample(args)
    else:
        cmd_report(args)


if __name__ == "__main__":
    main()
