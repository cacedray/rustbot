// dotenv FIRST. It used to be loaded as a side effect of requiring
// discord/DiscordBot.js — the only .config() call in the repo — so removing
// Discord from this process silently stopped .env from loading at all.
require("dotenv").config();

// Then, before anything logs: the admin console viewer's tail starts at line one
// of the process, not at whatever point the wiring got to.
require("./util/consoleBuffer.js").install();

const FCMListener = require("./fcm/FCMListener.js");
const BotManager = require("./gm/BotManager.js");
const RestHandler = require("./rest/RestHandler.js");
const StatusSocket = require("./wss/StatusSocket.js");
const BridgeClient = require("./discord/bridgeClient.js");
const { makeLog } = require("./util/log.js");
const { requireControlKey } = require("./util/controlKey.js");

const log = makeLog("app");

// Wiring: BotManager is the registry everything else attaches itself to.
// (The old stdin CLI was removed — it called BotManager methods that no longer
// exist and containers have no interactive stdin anyway.)
const botManager = new BotManager();
// Disk hygiene for the rustmaps overlay cache: drop PNGs for maps that have
// been wiped away since. Cache-grade and slow-ish (a directory walk), so it is
// fire-and-forget at boot and never blocks startup.
if (botManager.rustmapsOverlays && botManager.rustmapsOverlays.disk) {
	botManager.rustmapsOverlays.disk.prune().catch(() => {});
}
const rest = new RestHandler(botManager);
const wss = new StatusSocket(botManager);
const fcm = new FCMListener(botManager);

// Discord runs in its own container now (discord/index.js). This process only
// PUSHES to it — mirrored team chat and the 60s status panel — over the same
// control key the backend uses. Still optional: with no DISCORD_BRIDGE_URL the
// client no-ops exactly as the old missing-token path did, which is what keeps
// a game-only stack unchanged.
const bridge = new BridgeClient(process.env.DISCORD_BRIDGE_URL, requireControlKey());
botManager.setDiscord(bridge);
log.info(
	bridge.enabled
		? `Discord bridge at ${process.env.DISCORD_BRIDGE_URL}`
		: "Discord disabled: no DISCORD_BRIDGE_URL set",
);
// The health monitor's "is Discord connected" answer rides this probe (see
// BridgeClient.status()). Armed here, once, so tests constructing clients
// never spin timers.
bridge.startProbing();

process.on("unhandledRejection", (reason) => {
	// Log the actual reason — "typeof reason" hid a fleet of real errors (e.g. sends
	// on torn-down sockets) behind "reason: object" for weeks.
	log.error(
		"unhandled rejection:",
		reason instanceof Error ? reason.stack : require("util").inspect(reason, { depth: 3 }),
	);
});

// An uncaught exception is now a REAL bug, so treat it as one: log it loudly and die,
// letting docker's `restart: always` bring us back clean.
//
// It did not used to mean that. Every failed dial to a restarting game server arrived
// here (rustplus.js emits 'error', and an EventEmitter with no 'error' listener throws)
// — 411 of them in four days. Logging and carrying on was the only survivable response,
// which meant a genuine crash ALSO just got logged and carried on: the process limped
// along in Node's explicitly-undefined post-exception state, no restart, no alert, and
// the evidence buried under connection spam. RustPlusBot now handles socket errors at
// the socket, so anything still reaching this handler is unexpected and worth dying for.
//
// The restart is the signal: `docker inspect -f '{{.RestartCount}}' rustplusapp` going
// non-zero is now unambiguous, and the fatal line below says exactly why.
process.on("uncaughtException", (err) => {
	log.error("FATAL uncaught exception - restarting:", err && err.stack ? err.stack : err);
	try {
		botManager.shutdown(); // close sockets cleanly so servers don't hold zombie sessions
	} catch (shutdownErr) {
		log.error("shutdown during fatal failed:", shutdownErr.message);
	}
	process.exit(1);
});

// Periodic health line. This is the "what happened last Tuesday?" record: with one of
// these every 5 minutes, any future incident can be placed on a timeline — when bots
// dropped, when they came back, whether memory was climbing, and whether any timer
// leaked (trackers/feeds should never exceed the bot/server counts; see BotManager.health).
const HEARTBEAT_MS = 5 * 60 * 1000;
setInterval(() => {
	// Before the snapshot, so a rebuild shows up in the same line that would
	// otherwise have reported fcm=6/7 forever with nothing acting on it.
	try {
		botManager.sweepStuckFcmListeners();
	} catch (err) {
		log.warn("fcm sweep failed:", err.message);
	}
	const h = botManager.health();
	const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
	log.info(
		`health bots=${h.bots} connected=${h.connected} down=${h.down} ` +
			`trackers=${h.trackers} feeds=${h.feeds} timers=${h.timers} ` +
			`fcm=${h.fcmLive}/${h.fcm} ` +
			`rss=${rssMb}MB uptime=${Math.floor(process.uptime())}s`,
	);
}, HEARTBEAT_MS).unref();

log.info(
	`node-bot starting (pid ${process.pid}, node ${process.version}, ` +
		`log level ${process.env.LOG_LEVEL || "info"})`,
);

// Graceful shutdown: docker stop / redeploy sends SIGTERM (the dockerfile execs
// node as PID 1 so it actually arrives). Closing every Rust+ socket cleanly
// keeps the game servers from holding zombie sessions into the next start.
let shuttingDown = false;
function shutdown(signal) {
	if (shuttingDown) return;
	shuttingDown = true;
	log.info(`${signal} received - shutting down`);
	try {
		botManager.shutdown();
	} catch (err) {
		log.error("shutdown error:", err.message);
	}
	// Timers/sockets are closed; exit explicitly so nothing keeps the loop alive.
	process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
