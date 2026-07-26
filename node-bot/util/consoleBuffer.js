// In-memory tail of this process's console, for the admin panel's console
// viewer. Hooks console.log/info/warn/error/debug globally — every logger in
// the repo (util/log.js) and every stray library line sinks to console.*, so
// this one hook sees the same stream `docker logs` does. The original console
// methods keep running untouched; docker log collection notices nothing.
//
// A ring buffer, not a file: the container's json-file logs already persist to
// disk with rotation — this exists so an admin can watch the tail live from the
// web UI without shell access. Bounded, so a chatty bot can't grow the heap.

const util = require("util");

const CAPACITY = 1000;
// One pathological line (a dumped object, a stack) must not blow up every
// admin poll that follows it.
const MAX_LINE_CHARS = 4000;

const entries = [];
let seq = 0;
// Cumulative since process start — the "are there errors?" overview number,
// independent of how much of the tail the ring still holds.
const totals = { error: 0, warn: 0 };
let installed = false;

function record(level, args) {
	let text;
	try {
		text = util.format(...args);
	} catch {
		text = String(args && args[0]);
	}
	if (text.length > MAX_LINE_CHARS) text = text.slice(0, MAX_LINE_CHARS) + " …[truncated]";
	entries.push({ seq: ++seq, ts: Date.now(), level, text });
	if (entries.length > CAPACITY) entries.shift();
	if (level === "error") totals.error++;
	else if (level === "warn") totals.warn++;
}

/**
 * Install the console hook. Idempotent; call ONCE, as the first thing index.js
 * does, so startup lines are captured too. The recorder is wrapped in its own
 * try so a bug here can never take down the logging path it shadows.
 */
function install() {
	if (installed) return;
	installed = true;
	for (const [method, level] of [
		["log", "info"],
		["info", "info"],
		["warn", "warn"],
		["error", "error"],
		["debug", "debug"],
	]) {
		const original = console[method].bind(console);
		console[method] = (...args) => {
			try {
				record(level, args);
			} catch {
				/* recording must never break logging */
			}
			original(...args);
		};
	}
}

/** Last `lines` entries plus the cumulative error/warn totals. */
function snapshot(lines) {
	const n = Math.max(1, Math.min(Number(lines) || 300, CAPACITY));
	return {
		available: true,
		source: "node",
		lines: entries.slice(-n),
		counts: { error: totals.error, warn: totals.warn },
	};
}

// Test hook: reset state so cases don't bleed into each other. The console
// methods stay hooked (install is one-way by design).
function _reset() {
	entries.length = 0;
	seq = 0;
	totals.error = 0;
	totals.warn = 0;
}

module.exports = { install, snapshot, _reset, CAPACITY };
