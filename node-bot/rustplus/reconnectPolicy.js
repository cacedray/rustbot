// Pure reconnect timing + human-readable durations. Kept out of RustPlusBot so the
// policy can be tested without a socket.
//
// Why backoff at all: the game servers restart on a schedule (ours: daily ~14:05 UTC,
// down ~5 min). The old fixed 5s retry meant one 5-minute restart cost ~60 dial
// attempts, ~60 "socket down" lines and ~60 stack traces — all of them re-stating the
// single fact "the server is not up yet". Backing off says it once and then waits.

const BASE_MS = 5000;
const MAX_MS = 60000;
// Proportion of the delay to spread randomly either side of it (±30%).
const JITTER = 0.3;

// Delay before dial number `attempts + 1`. First two dials are prompt (a blip is
// usually over in seconds), then double up to a 1-minute ceiling — a server that has
// been down 5 minutes does not deserve to be probed every 5 seconds.
//   0 -> 5s   1 -> 5s   2 -> 10s   3 -> 20s   4 -> 40s   5+ -> 60s
// A 5-minute outage is ~10 dials instead of ~60.
function baseDelay(attempts) {
	if (!Number.isFinite(attempts) || attempts <= 1) return BASE_MS;
	return Math.min(BASE_MS * 2 ** (attempts - 1), MAX_MS);
}

/**
 * The backoff above, spread by ±30%.
 *
 * Backoff alone still leaves every bot on one game server perfectly
 * synchronised: they all drop at the same instant when that server restarts,
 * all count the same attempts, and so all redial in lockstep. They also share a
 * single per-IP token bucket at the far end — so the synchronised burst is
 * exactly what trips the throttling that then extends the outage for everyone.
 * Spreading the dials is what stops the recovery from being self-defeating.
 *
 * `random` is injectable so tests can pin it. 0.5 means "no jitter".
 */
function reconnectDelay(attempts, random = Math.random) {
	const spread = 1 + (random() * 2 - 1) * JITTER;
	return Math.round(baseDelay(attempts) * spread);
}

// "4m54s" / "45s" / "1h02m" — outage lengths, meant to be read at a glance in a log.
function formatDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) ms = 0;
	const total = Math.round(ms / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
	return `${s}s`;
}

module.exports = { reconnectDelay, baseDelay, formatDuration, BASE_MS, MAX_MS, JITTER };
