#!/usr/bin/env python3
"""Resource sampler for capacity planning. Runs ON the server, reads cgroup v2.

Why not `docker stats --no-stream` on a sleep loop: that reports CPU from a single
~1s window, so on a 30s loop you observe about 3% of wall-clock time and every
spike in between is invisible. Sizing a box off spot checks under-counts a bursty
Node/JVM workload badly.

This reads the kernel's *cumulative* counters instead (cpu.stat usage_usec,
io.stat, /proc/<pid>/net/dev). A delta between two samples covers 100% of the
interval no matter how far apart they are, so mean CPU is exact and nothing is
missed. It costs a few file reads per tick instead of spawning a docker client.

Three outputs, all append-only CSV, flushed every tick so they survive a kill:
  containers.csv  per container per tick
  host.csv        whole-box totals, PSI saturation, and the running-bot count
  marks.csv       manual "load level changed" annotations (see --mark)

Memory is reported three ways because they answer different questions:
  mem_ws_mb    working set (memory.current - inactive_file) = what `docker stats`
               shows. The practical "how much RAM does it need" number.
  mem_anon_mb  anonymous pages: heap/stack, NOT reclaimable. The hard floor.
  mem_peak_mb  kernel high-water mark since container start. Sizing must clear it.

Usage (on the server):
    python3 bench-sample.py --out ~/bench --interval 5
    python3 bench-sample.py --out ~/bench --mark "8 bots running"
"""
import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

CG = "/sys/fs/cgroup"
SLICE = f"{CG}/system.slice"

# Containers we are actually sizing, by compose stack. Everything else on the box
# (home-system, twitch-atlas, cloudflared) is logged as scope "other" so its CPU
# can be subtracted from the host totals rather than silently inflating them.
# Both stacks share the home server since 2026-08-04, so scoping them apart here
# is what stops dev's idle containers being averaged into prod's sizing numbers.
PROD = {"mongodb", "rustplusbackend", "rustplusapp", "rustplusweb", "bmgateway",
        "rustplusmgr", "rustpluscommunity"}
DEV = {"dev-mongodb", "dev-rustplusbackend", "dev-rustplusapp", "dev-rustplusweb",
       "dev-bmgateway", "dev-rustplusmgr", "dev-rustpluscommunity"}

C_COLS = ["ts", "epoch", "scope", "name", "cpu_cores", "cpu_user_cores",
          "cpu_sys_cores", "throttled_pct", "mem_ws_mb", "mem_anon_mb",
          "mem_file_mb", "mem_sock_mb", "mem_peak_mb", "mem_limit_mb",
          "swap_mb", "mem_hit_limit", "oom_kills", "pids", "rx_kbs", "tx_kbs",
          "io_r_kbs", "io_w_kbs"]

H_COLS = ["ts", "epoch", "cpu_busy_cores", "cpu_iowait_cores", "ncpu", "load1",
          "load5", "mem_total_mb", "mem_used_mb", "mem_avail_mb", "cache_mb",
          "swap_used_mb", "psi_cpu10", "psi_mem10", "psi_io10", "running_bots"]


def read(path, default=""):
    try:
        with open(path) as fh:
            return fh.read()
    except OSError:
        return default


def kv(text):
    """Parse the 'key value' stanza format used by cpu.stat / memory.stat / meminfo."""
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
    """name -> (cgroup scope dir, host pid). Re-run periodically: a container that
    restarts gets a new scope path and a new pid, and its counters reset with it."""
    try:
        names = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}} {{.ID}}"],
            capture_output=True, text=True, timeout=30).stdout.split()
    except Exception:
        return {}
    pairs = list(zip(names[::2], names[1::2]))
    found = {}
    for name, short in pairs:
        try:
            pid = subprocess.run(
                ["docker", "inspect", "-f", "{{.State.Pid}}", short],
                capture_output=True, text=True, timeout=30).stdout.strip()
        except Exception:
            pid = "0"
        # The scope dir carries the full 64-char id; docker ps gives 12.
        hits = [d for d in os.listdir(SLICE)
                if d.startswith(f"docker-{short}") and d.endswith(".scope")]
        if hits:
            found[name] = (os.path.join(SLICE, hits[0]), pid)
    return found


def net_bytes(pid):
    """rx, tx for the container's netns. Excludes lo, which is the backend<->bot
    and app<->mongo chatter — real traffic, but not what a cloud bill measures."""
    rx = tx = 0
    for line in read(f"/proc/{pid}/net/dev").splitlines()[2:]:
        iface, _, rest = line.partition(":")
        if iface.strip() == "lo":
            continue
        f = rest.split()
        if len(f) >= 9:
            rx += int(f[0])
            tx += int(f[8])
    return rx, tx


def io_bytes(scope):
    """Sum io.stat, de-duplicating device-mapper rows that mirror the raw disk."""
    seen, r, w = set(), 0, 0
    for line in read(f"{scope}/io.stat").splitlines():
        d = dict(p.split("=", 1) for p in line.split()[1:] if "=" in p)
        key = (d.get("rbytes"), d.get("wbytes"))
        if key in seen:
            continue
        seen.add(key)
        r += int(d.get("rbytes", 0))
        w += int(d.get("wbytes", 0))
    return r, w


def bot_count():
    """Running bots on the prod stack — the workload variable every resource
    number here has to be divided by. Empty on failure, never fatal."""
    try:
        out = subprocess.run(
            ["docker", "exec", "rustplusapp", "sh", "-c",
             'curl -s -m 5 -H "x-bot-key: $BOT_CONTROL_KEY" '
             'http://localhost:2266/bots/running'],
            capture_output=True, text=True, timeout=20).stdout.strip()
        data = json.loads(out)
        if isinstance(data, dict):
            for key in ("bots", "running", "servers"):
                if isinstance(data.get(key), (list, dict)):
                    data = data[key]
                    break
        return str(len(data))
    except Exception:
        return ""


def sample_containers(now, ts, cts, prev, interval, wr):
    for name, (scope, pid) in sorted(cts.items()):
        cpu = kv(read(f"{scope}/cpu.stat"))
        mem = kv(read(f"{scope}/memory.stat"))
        ev = kv(read(f"{scope}/memory.events"))
        rx, tx = net_bytes(pid)
        ior, iow = io_bytes(scope)
        cur = {"t": now, "cpu": cpu.get("usage_usec", 0),
               "u": cpu.get("user_usec", 0), "s": cpu.get("system_usec", 0),
               "th": cpu.get("throttled_usec", 0), "rx": rx, "tx": tx,
               "ior": ior, "iow": iow}
        p = prev.get(name)
        prev[name] = cur
        if not p:
            continue                       # first tick: no delta yet
        dt = now - p["t"]
        if dt <= 0 or cur["cpu"] < p["cpu"]:
            continue                       # container restarted; counters reset

        def rate(k, div=1.0):
            return (cur[k] - p[k]) / dt / div

        limit = read(f"{scope}/memory.max", "max").strip()
        wr("containers", [
            ts, f"{now:.0f}",
            "prod" if name in PROD else "dev" if name in DEV else "other",
            name,
            f"{rate('cpu', 1e6):.4f}", f"{rate('u', 1e6):.4f}",
            f"{rate('s', 1e6):.4f}",
            f"{100 * rate('th', 1e6):.2f}",
            f"{(int(read(f'{scope}/memory.current', '0') or 0) - mem.get('inactive_file', 0)) / 2**20:.1f}",
            f"{mem.get('anon', 0) / 2**20:.1f}",
            f"{mem.get('file', 0) / 2**20:.1f}",
            f"{mem.get('sock', 0) / 2**20:.1f}",
            f"{int(read(f'{scope}/memory.peak', '0') or 0) / 2**20:.1f}",
            "" if limit == "max" else f"{int(limit) / 2**20:.0f}",
            f"{int(read(f'{scope}/memory.swap.current', '0') or 0) / 2**20:.1f}",
            str(ev.get("max", 0)), str(ev.get("oom_kill", 0)),
            read(f"{scope}/pids.current", "0").strip(),
            f"{rate('rx', 1024):.1f}", f"{rate('tx', 1024):.1f}",
            f"{rate('ior', 1024):.1f}", f"{rate('iow', 1024):.1f}"])


def sample_host(now, ts, prev, bots, wr):
    f = read("/proc/stat").splitlines()[0].split()[1:]
    j = [int(x) for x in f]
    tot, idle, iow = sum(j), j[3], j[4]
    p = prev.get("host")
    prev["host"] = {"t": now, "tot": tot, "idle": idle, "iow": iow}
    if not p:
        return
    dtot = tot - p["tot"]
    if dtot <= 0:
        return
    ncpu = os.cpu_count() or 1
    busy = (dtot - (idle - p["idle"]) - (iow - p["iow"])) / dtot * ncpu
    wait = (iow - p["iow"]) / dtot * ncpu
    m = kv(read("/proc/meminfo"))
    load = read("/proc/loadavg").split()

    def psi(res):
        for line in read(f"/proc/pressure/{res}").splitlines():
            if line.startswith("some"):
                return line.split("avg10=")[1].split()[0]
        return ""

    wr("host", [
        ts, f"{now:.0f}", f"{busy:.3f}", f"{wait:.3f}", str(ncpu),
        load[0] if load else "", load[1] if len(load) > 1 else "",
        f"{m.get('MemTotal', 0) / 1024:.0f}",
        f"{(m.get('MemTotal', 0) - m.get('MemAvailable', 0)) / 1024:.0f}",
        f"{m.get('MemAvailable', 0) / 1024:.0f}",
        f"{(m.get('Cached', 0) + m.get('Buffers', 0)) / 1024:.0f}",
        f"{(m.get('SwapTotal', 0) - m.get('SwapFree', 0)) / 1024:.0f}",
        psi("cpu"), psi("memory"), psi("io"), bots])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.expanduser("~/bench"))
    ap.add_argument("--interval", type=float, default=5.0)
    ap.add_argument("--mark", help="append a labelled marker and exit")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    files = {}

    def wr(which, row):
        fh = files[which]
        fh.write(",".join(str(c).replace(",", ";") for c in row) + "\n")
        fh.flush()

    def open_csv(which, cols):
        path = os.path.join(args.out, f"{which}.csv")
        new = not os.path.exists(path) or os.path.getsize(path) == 0
        files[which] = open(path, "a", buffering=1)
        if new:
            files[which].write(",".join(cols) + "\n")

    now = time.time()
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    if args.mark:
        open_csv("marks", ["ts", "epoch", "label"])
        wr("marks", [ts, f"{now:.0f}", args.mark])
        print(f"marked: {ts}  {args.mark}")
        return 0

    open_csv("containers", C_COLS)
    open_csv("host", H_COLS)
    open_csv("marks", ["ts", "epoch", "label"])

    cts, prev = discover(), {}
    bots, last_disc, last_bots = "", now, 0.0
    print(f"sampling {len(cts)} containers every {args.interval}s -> {args.out}")
    sys.stdout.flush()

    while True:
        now = time.time()
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        if now - last_disc > 60:            # pick up restarts / new containers
            cts, last_disc = discover(), now
        if now - last_bots > 30:            # docker exec is the one costly call
            bots, last_bots = bot_count(), now
        try:
            sample_containers(now, ts, cts, prev, args.interval, wr)
            sample_host(now, ts, prev, bots, wr)
        except Exception as exc:            # a sampler must never die on one bad read
            print(f"[warn] {exc}", flush=True)
        # Sleep to the next absolute tick so the series does not drift.
        time.sleep(max(0.2, args.interval - (time.time() - now)))


if __name__ == "__main__":
    raise SystemExit(main())
