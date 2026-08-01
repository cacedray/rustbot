const RustPlus = require("@liamcottle/rustplus.js");
const RustCommandHandler = require("./RustCommandHandler.js");
const PlayerTracker = require("../tracking/PlayerTracker.js");
const GroupTracker = require("../tracking/GroupTracker.js");
const { sanitizeForChat } = require("./chatSanitizer.js");
const { diffWatchedListings } = require("./vendingWatch.js");
const { matchItemId } = require("./itemMatcher.js");
const {
	isToolCupboard,
	upkeepMessage,
	upkeepSummaryLines,
	diffUpkeepAlerts,
	missingUpkeepText,
} = require("./upkeep.js");
const { buildStatusEmbed, formatRustTime } = require("./statusPanel.js");
const { RateCurve, currentRate, nextSunEvent } = require("./gameClock.js");
const {
	wipeStateFromInfo,
	isCompleteWipeState,
	hasWipeHappened,
} = require("./wipeDetect.js");
const {
	stripQuotes,
	findDeviceByName,
	classifyDeviceAdd,
} = require("./deviceAdd.js");
const {
	findGroupByName,
	classifyGroupCreate,
	classifyGroupAdd,
	classifyGroupRemove,
	classifyGroupDelete,
	classifyGroupToggle,
	classifyGroupSet,
} = require("./deviceGroups.js");
const { RecentMessages } = require("./recentMessages.js");
const { shouldSend } = require("./outboundGate.js");
const { stepChatSend } = require("./chatMute.js");
const {
	initPairing,
	classifyInfoResponse,
	stepPairing,
	describePairing,
} = require("./pairingState.js");
const { splitForChat } = require("./chatSplit.js");
const { reconnectDelay, formatDuration } = require("./reconnectPolicy.js");
const { ApiLedger, classifyAppRequest } = require("./apiLedger.js");
const { markerPosition, isOffMap, parseGridRef } = require("./mapCoords.js");
const { diffTeamPresence } = require("./teamPresence.js");
const { stepTeamTimes, renderTeamTimesEvent } = require("./teamTimes.js");
const {
	stepTeamLastOnline,
	serializeTeamLastOnline,
	deserializeTeamLastOnline,
} = require("./teamLastOnline.js");
const { initHibernation, stepHibernation } = require("./hibernation.js");
const { specificOrders, direktOrders, findOptions } = require("./shopLookup.js");
const {
	mainCurrencies,
	competeMarket,
	competeLines,
} = require("./competeLookup.js");
const { createTranslateClient } = require("./translateClient.js");
const { normalizeTargetLang, isAsciiSafeLang } = require("./translateLangs.js");
const { makeLog } = require("../util/log.js");
const { clearInterval } = require("timers");

// Loaded ONCE per process and shared by every bot.
//
// startUp() runs on every 'connected' event, so these were readFileSync +
// JSON.parse of a ~340 KB table per bot per RECONNECT, each bot then keeping its
// own parsed copy — roughly 350 MB of heap at 1,000 bots, for identical data.
// Every use is a read (matchItemId / find), so one shared table is correct.
//
// require() also resolves relative to THIS file, where readFileSync("./…") was
// relative to the process working directory — it only worked because the
// container happens to start in node-bot/.
const tableLog = makeLog("bot");
let ALL_ITEMS = [];
let PAYMENT_ITEMS = [];
try {
	ALL_ITEMS = require("../rustItems.json");
} catch (e) {
	tableLog.error("rustItems.json missing - item lookups will match nothing");
}
try {
	PAYMENT_ITEMS = require("../paymentIds.json");
} catch (e) {
	tableLog.error("paymentIds.json missing - currency lookups will match nothing");
}

class RustPlusBot {
	serverName = "undefined";
	// The bot shares the owner's Steam identity in team chat, so steamId can't tell the
	// bot's own lines apart from the owner typing. We remember what we send and match it
	// back on echo: relaySends = lines we've already surfaced to Discord ourselves (Discord
	// relays + dual-surface replies, suppressed from the mirror), botSends = bot replies/alerts
	// (labelled "BOT"). Anything unmatched is a real player. See chat handling below.
	relaySends = new RecentMessages(20);
	botSends = new RecentMessages(50);
	// text -> last-send ms; identical lines within the window are suppressed locally
	// because the server silently drops them anyway (see _sendRaw / outboundGate.js).
	outboundSent = new Map();
	// Some servers refuse ALL Rust+ chat (message_not_sent) while the paired
	// account is offline (seen on Rustafied EU Long, 2026-07-26). Tracked so the
	// bot can SAY so once (Discord + admin log) and mirror refused announcements
	// to Discord instead of dropping everything silently. See chatMute.js.
	chatMute = { active: false, rejects: 0, since: 0 };
	// !watch: itemId -> itemName being watched, and the listing keys already announced
	// (markerId|itemId). Checked each marker poll via diffWatchedListings.
	// The watch list is persisted on the bot doc (loadWatchedItems /
	// persistWatchedItems) so it survives restarts; watchSeen is not — a reload
	// re-seeds current listings silently.
	watchedItems = new Map();
	watchSeen = new Set();
	watchLoaded = false;
	watchReloadTimer = null;
	// !upkeep: monitor (device) ids already alerted as low so the poll doesn't spam;
	// re-arms when upkeep climbs back above the threshold. See deviceMaintenance.
	upkeepAlerted = new Set();
	// Entity id of the most recent smart-device pairing — !adddevice <name> without
	// an id defaults to it (pair -> name is the normal flow). In-memory only: after
	// a restart the explicit-id form still works, and it's cleared on wipe.
	// Consumed by the !add that saves it, and expires after PAIRING_FRESH_MS —
	// an id-less !add half a day later must not silently grab a forgotten id.
	lastPairedId = null;
	lastPairedAt = 0;
	// 10-min device pass: wipe check, destroyed-device removal, upkeep alerts.
	maintenanceInterval;
	// One-shot wipe check right after (re)connect — wipes always come with a
	// server restart, so reconnect is the moment a wipe becomes visible.
	wipeCheckTimeout;
	wipeCheckInFlight = false;
	// Live Discord status panel (pinned, self-editing embed) — see startStatusPanel.
	statusInterval;
	// Teammate-death polling (team-specific, so per bot — unlike map markers).
	deathInterval;
	connectionInterval;
	connectionTimeout;
	serverInfo;
	teamInfo;
	// "The game server refuses this pairing" latch (rustplus/pairingState.js).
	// A dead playerToken is invisible at the socket layer — Rust+ has no login —
	// so this is the only thing that tells a connected-but-rejected bot apart
	// from a healthy one.
	pairing = initPairing();
	// --- connection lifecycle (see initConnection / keepConAlive / noteDown) ---
	// Terminal flag. stop() sets it first, and every timer callback, retry chain and
	// reconnect path checks it — a stopped bot must never dial, poll or send again.
	stopped = false;
	// False until the first successful connect. Distinguishes "never came up" from
	// "was up and dropped", which want different wording and different chat behaviour.
	everConnected = false;
	// When the current outage started (null while connected), how many dials we have
	// made in it, and when we last said so out loud. Transitions get logged; attempts
	// do not.
	downSince = null;
	reconnectAttempts = 0;
	lastDownLog = 0;
	// Earliest time the next dial may happen. Stamped once per attempt so the
	// jittered delay is sampled once, not re-rolled on every watchdog tick.
	nextDialAt = 0;
	// Last time the server PROVED it was alive (a response arrived, or the socket
	// just connected). "websocket open" alone is not that proof: a restarting game
	// server can leave the TCP link established but mute for its entire ~20-min
	// reboot (2026-07-19, Rustopia) — see the stall guard in keepConAlive().
	lastAliveAt = 0;
	// Rust+ API call tracking against the game server's token buckets — survives
	// reconnects (each new socket gets re-wrapped in initConnection). See
	// apiLedger.js for the limits; throttled low-bucket warning below.
	apiLedger = new ApiLedger();
	lastBucketWarn = 0;
	// !teamtimes: online/offline + AFK chat announcements. Default OFF; toggled
	// per bot and PERSISTED on the bot doc (backend /bots/setTeamTimes), so the
	// setting survives restarts — the constructor takes it from the /bots/start
	// payload. The state machine (teamTimes.js) runs on every team poll
	// regardless, so toggling on knows how long someone has ALREADY been idle.
	teamTimesEnabled = false;
	teamTimesState = null;
	// Per-member "last seen online" stamps for the web team panel (steamId ->
	// epoch ms), maintained by every team poll and PERSISTED on the bot doc
	// (backend /bots/setTeamLastOnline) so an offline teammate's "last online
	// 2d5h ago" survives restarts. Unlike the teamTimes machine above, these
	// stamps are meaningful across sessions — that's why they persist and it
	// doesn't. Write policy mirrors the hibernation stamp: one write per
	// observed online->offline transition + a 30-min heartbeat while anyone
	// is on (see stepHibernationState below).
	teamLastOnline = new Map();
	teamOnlineIds = null; // last poll's online set (null until the first poll)
	teamLastOnlinePersistedAt = 0;
	// Hibernation (see rustplus/hibernation.js): 24h without a single teammate
	// online -> release the shared marker feed, pause BM tracking, team poll
	// down to 1/min (which stays on as the wake sensor). The last-online stamp
	// is persisted on the backend bot doc (throttled below) so a redeploy
	// resumes the 24h clock instead of restarting it.
	hibernation = { lastTeamOnlineAt: null, hibernating: false };
	// Whether THIS process announced the sleep in team chat — a boot straight
	// into hibernation is silent, and its eventual wake stays silent too.
	hibernationAnnounced = false;
	lastTeamPollAt = 0; // gates the team poll to 1/min while hibernating
	prevAnyTeamOnline = null; // last poll's "anyone online?" (persist-on-freeze)
	lastTeamOnlinePersistedAt = 0; // backend write throttle
	// Every ad-hoc setTimeout this bot arms. Retry chains (pushServerName, the status
	// panel kick, the tracker's backend reload) used to be untracked, so they outlived
	// stop() and fired into a torn-down instance.
	timers = new Set();
	// --- Live-dashboard lazy caches (web /servers page) ---
	// Refreshed ONLY from getDashboardSnapshot reads — i.e. while a web viewer
	// is actually watching — and at most once per interval, so an idle bot pays
	// zero extra Rust+ tokens and a watched one pays ~1/min (time) + ~N/min
	// (device scan, N = paired devices).
	gameTime = null; // { time, sunrise, sunset, dayLengthMinutes, fetchedAt }
	gameTimeFetchedAt = 0;
	gameTimeInflight = false;
	// serverInfo itself is seeded once at connect (setServerInfo) — fine for
	// mapSize/seed, but players/queued go stale within minutes, which is why the
	// header pop used to read whatever the count was when the bot dialled in.
	serverInfoFetchedAt = 0;
	serverInfoInflight = false;
	// Learned in-game-clock rate curve (see rustplus/gameClock.js). Fed by EVERY
	// getTime this bot makes — the status panel's 60s refresh, the dashboard's
	// lazy poll, !time itself — so it costs no extra Rust+ calls and fills in
	// within one in-game cycle.
	clockCurve = new RateCurve();
	deviceStates = null; // scanDevices() result: [{id,name,payload,type,notFound}]
	deviceStatesFetchedAt = 0;
	deviceGroupsCache = null; // backend groups map, for the dashboard's sync snapshot
	deviceGroupsFetchedAt = 0;
	deviceScanInflight = false;
	deviceGroupsInflight = false;

	constructor(
		botId,
		server,
		port,
		playerId,
		playerToken,
		botManager,
		discordChannelId,
		teamTimesEnabled,
		lastTeamOnlineAt,
		teamLastOnline,
	) {
		this.botId = botId;
		this.server = server;
		this.port = port;
		this.playerId = playerId;
		this.playerToken = playerToken;
		this.botManager = botManager;
		this.discordChannel = discordChannelId;
		// Persisted !teamtimes toggle, delivered on the /bots/start payload.
		this.teamTimesEnabled = !!teamTimesEnabled;
		// Persisted per-member last-online stamps (also on the /bots/start
		// payload) — the first team poll prunes/refreshes them.
		this.teamLastOnline = deserializeTeamLastOnline(teamLastOnline);
		this.log = makeLog("bot").child(botId);
		// Persisted last-teammate-online stamp (also on the /bots/start payload).
		// Stale by >24h -> boot straight into hibernation: no marker feed, no BM
		// polling, until the 1/min team poll sees someone online again.
		this.hibernation = initHibernation(lastTeamOnlineAt, Date.now());
		if (this.hibernation.hibernating) {
			this.log.info(
				`starting hibernated (no teammate online since ${new Date(this.hibernation.lastTeamOnlineAt).toISOString()})`,
			);
		}
		// Server-global map events (heli/cargo/vending/oil) come from the shared
		// per-server feed — one marker poll per GAME SERVER, not per bot. A
		// hibernating bot doesn't take a feed at all (exitHibernation re-acquires
		// one), so it can never be the reason the shared poll keeps running.
		this.feed =
			!this.hibernation.hibernating && botManager && botManager.getMarkerFeed
				? botManager.getMarkerFeed(`${server}:${port}`)
				: null;
		// The tracker survives reconnects (only the socket is rebuilt below).
		this.playerTracker = new PlayerTracker(this);
		// Map groups (dashboard "add group") ride the tracker's roster poll.
		this.groupTracker = new GroupTracker(this);
		// !translate — unset DEEPL_API_KEY just makes the command reply "not set
		// up" instead of the bot erroring out.
		this.translateClient = process.env.DEEPL_API_KEY
			? createTranslateClient(process.env.DEEPL_API_KEY)
			: null;
		// Armed BEFORE the first dial, not inside startUp(). startUp() only ever runs on
		// a successful 'connected', so a bot whose FIRST dial failed — one started while
		// its game server was mid-restart, e.g. a redeploy landing in the nightly window —
		// never armed the checker and sat dead forever: no retry, no recovery, no log line.
		this.startConnectionChecker();
		this.initConnection();
	}

	// Run fn, and never let it escape as a process-level exception.
	//
	// This process hosts EVERY tenant's bot. Rust+ response callbacks, the ws
	// 'message' handler and timer bodies all run on the event loop with nothing
	// above them, so a throw in any of them reached index.js's uncaughtException
	// handler — which correctly treats that as fatal and calls process.exit(1).
	// The result was that one bot's bad response killed every other user's bot
	// too: a single `!heli` on a bot whose getInfo came back empty was enough.
	//
	// Nothing here tries to make the failure good. It scopes the blast radius to
	// the one bot that misbehaved and leaves a stack in that bot's log.
	guard(label, fn) {
		try {
			return fn();
		} catch (err) {
			this.log.error(
				`${label} threw (contained - other bots unaffected):`,
				err && err.stack ? err.stack : err,
			);
			return undefined;
		}
	}

	// Same, for a Rust+ response callback. Returns true on failure to honour the
	// library's contract: rustplus.js treats a truthy return as "handled", so the
	// payload isn't decoded and re-emitted a second time. It also only deletes the
	// seq→callback entry AFTER the callback returns, so a throw used to leak that
	// entry as well.
	guardResponse(callback, kind) {
		return (message) => {
			try {
				callback(message);
			} catch (err) {
				this.log.error(
					`rust+ ${kind} response handler threw (contained - other bots unaffected):`,
					err && err.stack ? err.stack : err,
				);
			}
			// ALWAYS report the message as handled. rustplus.js otherwise decodes
			// the entire payload a SECOND time and re-emits it:
			//
			//   var result = callback(message);
			//   delete this.seqCallbacks[seq];
			//   if (result) return;
			//   this.emit('message', this.AppMessage.decode(data));   // <- full re-decode
			//
			// No callback in this repo returned true, so every Rust+ response was
			// protobuf-decoded twice — the hottest being the 1.5s getMapMarkers
			// poll, which is the single biggest CPU line in the process. The only
			// consumer of the 'message' event is the team-chat broadcast handler,
			// and broadcasts carry no response.seq, so they never take this path
			// at all and are unaffected.
			return true;
		};
	}

	// An interval whose body can't take the process down. Same contract as
	// setInterval otherwise — returns the handle so teardown can clear it.
	guardedInterval(label, fn, ms) {
		return setInterval(() => this.guard(label, fn), ms);
	}

	// A setTimeout that stop() is guaranteed to kill, and that refuses to fire into a
	// stopped bot. Use this for every ad-hoc/retry timer — never bare setTimeout.
	later(fn, ms) {
		if (this.stopped) return null;
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			if (this.stopped) return;
			this.guard("deferred timer", fn);
		}, ms);
		this.timers.add(timer);
		return timer;
	}

	// The ONE place a Rust+ socket + its handlers get built — the constructor and
	// the reconnect path used to carry separate copies of this block, and they had
	// already drifted once (only one of them guarded connect()).
	initConnection() {
		if (this.stopped) return;
		this.lastConnectAttempt = Date.now();
		this.rustplus = new RustPlus(
			this.server,
			this.port,
			this.playerId,
			this.playerToken,
		);
		// Count every outgoing request against the game server's token buckets.
		// Assigning on the INSTANCE shadows the prototype method, so the library's
		// internal this.sendRequest() calls (sendTeamMessage, getInfo, …) hit the
		// wrapper too — one hook covers every call site in the repo, including the
		// shared MarkerFeed polling through this bot as delegate. Tracking must
		// never break the socket write path, hence the try/catch.
		const origSendRequest = this.rustplus.sendRequest.bind(this.rustplus);
		this.rustplus.sendRequest = (data, callback) => {
			let kind = "request";
			try {
				kind = classifyAppRequest(data);
				const bucket = this.apiLedger.record(kind);
				if (
					bucket < RustPlusBot.API_BUCKET_WARN_FLOOR &&
					Date.now() - this.lastBucketWarn >= RustPlusBot.DOWN_LOG_THROTTLE_MS
				) {
					this.lastBucketWarn = Date.now();
					this.log.warn(
						`rust+ token bucket low (~${bucket.toFixed(1)}/25) - server may start dropping requests`,
					);
				}
			} catch (err) {
				/* ledger bugs must not take down the request path */
			}
			// The same shadow that catches every outgoing call also catches every
			// INCOMING response handler, because rustplus.js invokes them inside its
			// websocket 'message' listener where a throw becomes a fatal
			// uncaughtException for the whole process. Wrapping here covers every
			// call site in the repo at once — including the shared MarkerFeed's
			// polling while this bot is the delegate.
			return origSendRequest(
				data,
				callback ? this.guardResponse(callback, kind) : callback,
			);
		};
		// The handler is rebuilt per connection because it closes over the socket,
		// but its RATE BUDGETS must not be: they live on the bot and are handed in.
		//
		// Rebuilding them here meant the entity budget could not survive the
		// failure it exists to prevent. Flood the device commands, the game
		// server's token bucket empties, the server drops the socket,
		// keepConAlive rebuilds the handler, and the flood resumes with a full
		// 15 tokens. The translate "daily" cap had the same hole: its real
		// ceiling was 20 per reconnect, and Rust servers reboot daily.
		this.commandBudgets = this.commandBudgets || RustCommandHandler.newBudgets();
		this.RustCommandHandler = new RustCommandHandler(
			this.rustplus,
			this,
			this.botManager,
			Date.now,
			this.commandBudgets,
		);

		// Listeners BEFORE connect(), so a socket that fails fast can't beat us to it.
		//
		// The 'error' listener is load-bearing: rustplus.js forwards every websocket
		// failure as emit('error'), and an EventEmitter with no 'error' listener THROWS.
		// So each failed dial to a restarting server escaped as a process-level
		// uncaughtException (411 of them in 4 days) — which drowned the log AND made
		// uncaughtException worthless as a crash signal, since real bugs looked identical
		// to a server rebooting. Handling it here is what lets index.js treat a surviving
		// uncaughtException as fatal.
		this.rustplus.on("error", (err) =>
			this.noteDown((err && (err.code || err.message)) || "socket error"),
		);
		this.rustplus.on("disconnected", () => this.noteDown("socket closed"));
		this.rustplus.on("connected", () => {
			if (this.stopped) return;
			const first = !this.everConnected;
			const downMs = this.downSince ? Date.now() - this.downSince : 0;
			const attempts = this.reconnectAttempts;
			this.everConnected = true;
			this.downSince = null;
			this.reconnectAttempts = 0;
			// Clear the backoff deadline too, or a later drop would be held off by
			// the schedule of the outage that just ended.
			this.nextDialAt = 0;
			// Fresh link, fresh liveness clock — a stale stamp from the previous
			// socket must not trip the stall guard on a connection that just came up.
			this.lastAliveAt = Date.now();

			this.log.info(
				first
					? `connected to ${this.server}:${this.port}`
					: `reconnected after ${formatDuration(downMs)} down (${attempts} attempt${attempts === 1 ? "" : "s"})`,
			);
			if (!first) {
				this.botManager.logChat(this.botId, {
					kind: "system",
					sender: null,
					steamId: null,
					message: `Server back online - was down ${formatDuration(downMs)}`,
				});
			}

			// startUp() first so the team-chat listener is attached before the greeting
			// is sent — otherwise the greeting's echo races the listener and the
			// "Rustbot started!" status line is sometimes dropped from the Discord mirror.
			this.startUp();

			// ONLY a genuine cold start greets the team. Re-announcing on every reconnect
			// meant the game server's nightly restart read in team chat exactly like the
			// bot had crashed and come back — it hadn't; the SERVER had. The reconnect is
			// in the log above, where that belongs.
			if (first) this.sendTeamMessage("Rustbot started!");
		});

		try {
			this.rustplus.connect();
		} catch (err) {
			this.noteDown(err.message);
		}
	}

	// Any Rust+ response proves the link is genuinely alive. Stamped by the
	// team-info poll (1.5s, runs per bot whenever the socket claims connected)
	// and on connect itself; keepConAlive treats 30s without a stamp as dead.
	noteAlive() {
		this.lastAliveAt = Date.now();
	}

	// The single place that records "the socket is not up". Called from the error and
	// disconnected events and from the checker, so it must be safe to call repeatedly:
	// only the first call of an outage starts the clock and says anything.
	noteDown(reason) {
		if (this.stopped || this.downSince !== null) return;
		this.downSince = Date.now();
		this.lastDownLog = Date.now();
		this.log.warn(
			this.everConnected
				? `connection lost (${reason}) - reconnecting`
				: `cannot reach ${this.server}:${this.port} (${reason}) - retrying`,
		);
		// One admin-log row per outage (transitions only, like the log lines).
		// "Did the bot break?" usually means "the SERVER was down" — make that
		// readable in the panel without shell access to the container logs.
		this.botManager.logChat(this.botId, {
			kind: "system",
			sender: null,
			steamId: null,
			message: this.everConnected
				? `Server offline or restarting (${reason})`
				: `Server unreachable (${reason}) - retrying`,
		});
	}

	startUp() {
		// A reconnect does not mint a new playerToken, so re-arming every poll here
		// would just resume being refused at ~40 calls/min. The half-hour re-probe
		// armed by enterPairingFailure is the only thing that may bring us back,
		// and it survives reconnects (it lives in this.timers, which only stop()
		// clears).
		if (this.pairingBroken) {
			this.log.warn(
				"socket connected, but the rust+ pairing is still rejected - staying idle",
			);
			return;
		}

		// Shared module-level tables — see ALL_ITEMS. startUp() runs on every
		// reconnect, so these used to be re-read and re-parsed per bot per redial.
		this.allItems = ALL_ITEMS;
		this.paymentItems = PAYMENT_ITEMS;

		this.handleTeamCommands();
		if (this.feed) this.feed.subscribe(this); // idempotent across reconnects
		this.startDeathChecker();
		this.setServerInfo();
		this.setTeamInfo();
		// NB: the connection checker is armed in the constructor, not here — startUp()
		// only runs once we are already connected, which is far too late to be the thing
		// responsible for recovering a connection.
		this.playerTracker.start();
		this.groupTracker.start();
		this.loadWatchedItems(); // idempotent: no-ops once loaded (reconnects re-enter here)
		this.startDeviceMaintenance();
		this.startStatusPanel();

		// Wipe check shortly after connect (give the socket a moment to settle).
		// A wipe while we were offline is caught here via the persisted fingerprint.
		if (this.wipeCheckTimeout) clearTimeout(this.wipeCheckTimeout);
		this.wipeCheckTimeout = setTimeout(() => this.checkWipe(), 10000);
	}

	cleanupRustplusInstance() {
		const old = this.rustplus;
		if (!old) return;
		// The next instance needs its own team-message listener (see
		// handleTeamCommands); forgetting the marker here keeps that decision
		// keyed on a live object rather than on a dead one.
		this.teamCommandsBoundTo = null;
		// Null it first: disconnect() nulls the socket underneath, and anything that
		// reaches for this.rustplus in between must see "gone", not a half-torn object.
		this.rustplus = null;
		old.removeAllListeners();
		// Re-arm a no-op 'error' sink. removeAllListeners() just took ours away, and
		// terminate() below can still emit ECONNRESET — with no listener that emit
		// throws, which is the uncaughtException bug all over again, during teardown.
		old.on("error", () => {});
		try {
			old.disconnect();
		} catch (err) {
			this.log.warn("socket teardown failed:", err.message);
		}
	}

	startConnectionChecker() {
		if (this.connectionInterval) {
			clearInterval(this.connectionInterval);
			this.connectionInterval = null;
		}

		if (this.connectionTimeout) {
			clearTimeout(this.connectionTimeout);
			this.connectionTimeout = null;
		}

		this.connectionTimeout = setTimeout(() => {
			this.connectionInterval = this.guardedInterval(
				"connection checker",
				() => this.keepConAlive(),
				5000,
			);
		}, 5000);
	}

	// Give a fresh connect attempt this long before tearing it down again — the old
	// tear-down-every-5s loop aborted every slow handshake ("WebSocket was closed
	// before the connection was established" spam) and could never come back up on
	// a laggy server.
	static CONNECT_GRACE_MS = 15000;
	// At most one "still down" line per minute per bot, however often we dial. The
	// point of these is to make the SHAPE of an outage readable a week later, not to
	// narrate every attempt.
	static DOWN_LOG_THROTTLE_MS = 60000;
	// An open socket with NO responses for this long is treated as dead (half-open
	// TCP). The team-info poll answers every ~1.5s while the server is really up,
	// so 30s of silence is unambiguous — and generous enough for server-side lag.
	static STALL_MS = 30000;
	// While hibernating the ONLY regular poll is the 1/min team poll, so the
	// stall verdict needs a couple of missed answers, not a couple of seconds.
	static HIBERNATE_STALL_MS = 150000;
	// Warn (throttled to DOWN_LOG_THROTTLE_MS) when the estimated server-side
	// player bucket drops below this many tokens — the forensic breadcrumb for a
	// rate-limit disconnect, which otherwise reads as a plain connection failure.
	static API_BUCKET_WARN_FLOOR = 5;

	/**
	 * How many Rust+ websockets ONE source IP may hold open to ONE game server.
	 *
	 * MEASURED 2026-07-29 against a real server (staging branch, build 2631) —
	 * not read off a README. RCON reports `app.maxconnectionsperip: "5"`, and a
	 * connection sweep confirms it: the 6th concurrent socket from the same
	 * address is refused at the upgrade (non-101), not throttled. Editing the
	 * convar at runtime changes nothing (readback moves, behaviour does not), so
	 * treat 5 as fixed for a running server.
	 *
	 * It is genuinely PER SOURCE IP, not per server: with 5 held from one address
	 * a second address opened more at the same moment.
	 *
	 * This is the platform's real ceiling, and it is a hard refusal rather than
	 * the soft throttle everything here was designed around. One bot is one
	 * socket and every bot on this host shares one egress IP, so **5 bots per
	 * game server, across all users**, and the only thing that raises it is a
	 * second egress IP. The per-player token bucket modelled in apiLedger.js
	 * cannot bind first: 5 bots idle at ~6.7 tok/s against a 15 tok/s per-IP
	 * refill, so connections run out at roughly 44% of the token budget.
	 */
	static MAX_CONNECTIONS_PER_IP = 5;

	keepConAlive() {
		if (this.stopped) return;
		const rp = this.rustplus;
		const ws = rp && rp.websocket;

		if (rp && ws && rp.isConnected()) {
			// A REJECTED pairing makes silence meaningless: the bot has stopped
			// polling altogether, so nothing is expected to answer and "no responses
			// for 30s" is the correct steady state, not a fault. Left to run, the
			// guard below redialled every 30s forever and wrote an admin-log row
			// each time. A genuinely dead socket still surfaces through the
			// 'error'/'disconnected' events, which do not depend on traffic.
			if (this.pairingBroken) return;
			// Half-open guard: "connected" is only trusted while responses flow.
			// Without this, a server whose reboot never closed our TCP link reads
			// as up for the whole outage, and the eventual RST logs it as "down 1s".
			const stallMs = this.hibernating
				? RustPlusBot.HIBERNATE_STALL_MS
				: RustPlusBot.STALL_MS;
			if (Date.now() - this.lastAliveAt > stallMs) {
				this.noteDown(
					`no responses for ${Math.round(stallMs / 1000)}s (half-open socket)`,
				);
				this.cleanupRustplusInstance();
				this.initConnection();
			}
			return; // healthy (or redialing)
		}

		if (
			ws &&
			ws.readyState === 0 && // CONNECTING
			Date.now() - (this.lastConnectAttempt || 0) < RustPlusBot.CONNECT_GRACE_MS
		) {
			return; // handshake still in flight — let it finish
		}

		this.noteDown("socket down");

		// Back off between dials. A restarting game server is gone for ~5 minutes; the
		// old fixed-5s loop spent that budget on ~60 pointless dials.
		//
		// The deadline is stamped ONCE per attempt rather than recomputed on every
		// 5s tick. reconnectDelay jitters now, and re-rolling it each tick would
		// make the effective wait the MINIMUM across many draws — which collapses
		// the spread back to roughly the floor and undoes the point of it.
		const now = Date.now();
		if (now < (this.nextDialAt || 0)) return;

		this.reconnectAttempts++;
		this.nextDialAt = now + reconnectDelay(this.reconnectAttempts);
		if (now - this.lastDownLog >= RustPlusBot.DOWN_LOG_THROTTLE_MS) {
			this.lastDownLog = now;
			const next = Math.round(reconnectDelay(this.reconnectAttempts) / 1000);
			this.log.warn(
				`still down after ${formatDuration(now - this.downSince)} ` +
					`(${this.reconnectAttempts} attempts, next retry in ${next}s)`,
			);
		}

		// The shared feed keeps running — pickDelegate() skips this bot while
		// its socket is down and reads through another bot on the same server.
		this.cleanupRustplusInstance();
		this.initConnection();
	}

	setDiscordChannel(channelId) {
		this.discordChannel = channelId;
	}

	setTeamInfo() {
		this.rustplus.getTeamInfo((msg) => {
			const teamInfo = msg && msg.response && msg.response.teamInfo;
			if (teamInfo) this.teamInfo = teamInfo;
		});
	}

	// Every grid ref this bot ever prints is computed from serverInfo.mapSize, so
	// failing to get it is not a cosmetic loss. getInfo comes back empty when the
	// server is throttling us — exactly what happens when a batch of bots redials
	// one server after its nightly restart — and this used to be a single shot,
	// leaving that bot with no map size until the next reconnect hours later.
	static SERVER_INFO_RETRY_MS = 15000;
	static SERVER_INFO_MAX_ATTEMPTS = 8;
	// After the fast attempts, keep asking — slowly — instead of giving up for the
	// life of the connection. serverInfo is load-bearing far beyond grid refs: no
	// mapSize means mapVersionOf() is null, which means the live dashboard's map
	// and every overlay 404 FOREVER (observed 2026-07-30 on a server that answered
	// nothing for its first two minutes). Whatever suppressed getInfo — a restart
	// stampede, throttling, a rival session — clears eventually, and one request
	// per 5 min is nothing next to a permanently crippled bot.
	static SERVER_INFO_SLOW_RETRY_MS = 5 * 60 * 1000;

	// A getInfo that came back REJECTED but hasn't latched yet: re-probe fast, so
	// the second sample lands in seconds instead of holding a doomed bot at full
	// polling for the 15s transient clock.
	static PAIRING_PROBE_MS = 3000;
	// Once latched, the ONLY thing that can bring the bot back is new credentials
	// (a re-pair restarts it outright) or the server changing its mind. One token
	// every half hour keeps the door open without polling a wall.
	static PAIRING_REPROBE_MS = 30 * 60 * 1000;

	setServerInfo(attempt = 0) {
		this.rustplus.getInfo((res) => {
			const response = (res && res.response) || null;
			// getInfo is the closest thing Rust+ has to a login result (no team, no
			// entity, no map, no permissions involved), so classify it BEFORE
			// looking for payload — an explicit refusal is a different problem from
			// silence and must not be retried like one.
			const { verdict, error } = classifyInfoResponse(response);
			if (verdict !== "transient") {
				const event = this.notePairingVerdict(verdict, error);
				// exitPairingFailure ran startUp(), which armed a fresh chain.
				if (event === "recovered") return;
			}
			if (this.pairingBroken) {
				// Latched: enterPairingFailure owns the slow re-probe clock. Falling
				// through here would stack a second chain on top of it.
				return;
			}
			if (verdict === "rejected") {
				// Refused but not latched yet. Nothing below applies (there is no
				// info to read), so just get the confirming sample.
				this.later(() => this.setServerInfo(), RustPlusBot.PAIRING_PROBE_MS);
				return;
			}

			const info = response && response.info;
			if (info) {
				this.serverInfo = info;
				this.serverName = info.name;
				this.pushServerName();
			}
			if (info && info.mapSize) {
				// Recovered on a slow retry: say so, since the give-up was logged.
				if (attempt >= RustPlusBot.SERVER_INFO_MAX_ATTEMPTS) {
					this.log.info("getInfo recovered - map size known again");
				}
				return;
			}

			const slow = attempt + 1 >= RustPlusBot.SERVER_INFO_MAX_ATTEMPTS;
			// Log the transition ONCE, not on every slow retry.
			if (attempt + 1 === RustPlusBot.SERVER_INFO_MAX_ATTEMPTS) {
				this.log.warn(
					`getInfo returned no map size after ${RustPlusBot.SERVER_INFO_MAX_ATTEMPTS} attempts - ` +
						"grid refs read 'unknown' and the dashboard map is unavailable; " +
						"retrying every 5 min until the server answers",
				);
			}
			this.later(
				() => this.setServerInfo(attempt + 1),
				slow
					? RustPlusBot.SERVER_INFO_SLOW_RETRY_MS
					: RustPlusBot.SERVER_INFO_RETRY_MS,
			);
		});
	}

	get pairingBroken() {
		return !!(this.pairing && this.pairing.broken);
	}

	// Feed one classified getInfo verdict to the latch and run the transition.
	// Returns the event so the caller can tell a recovery (which re-armed
	// everything via startUp) from an ordinary sample.
	notePairingVerdict(verdict, error) {
		const { next, event } = stepPairing(this.pairing, verdict, Date.now(), error);
		this.pairing = next;
		if (event === "broken") {
			this.guard("pairing failure", () => this.enterPairingFailure());
		}
		if (event === "recovered") {
			this.guard("pairing recovery", () => this.exitPairingFailure());
		}
		return event;
	}

	// The game server has now refused this pairing twice in a row. Nothing the
	// bot does can change that answer: the playerToken is minted by pairing the
	// server in the Rust+ mobile app, so the fix is entirely the user's, and the
	// only useful things to do here are SAY so and STOP SPENDING.
	//
	// The teardown is hibernation's, plus the team poll. Hibernation keeps that
	// one running as its wake sensor; here it would just be 40 refusals a minute,
	// and the half-hour re-probe is the wake sensor instead.
	enterPairingFailure() {
		const detail = describePairing(this.pairing);
		const mins = Math.round(RustPlusBot.PAIRING_REPROBE_MS / 60000);
		this.log.error(
			`rust+ pairing REJECTED by ${this.server}:${this.port} ` +
				`(getInfo -> ${this.pairing.error}) - ${detail} ` +
				`Stopping all polling for this bot; re-checking every ${mins} min. ` +
				"Re-pair this server in the Rust+ mobile app to fix it.",
		);
		this.botManager.logChat(this.botId, {
			kind: "system",
			sender: null,
			steamId: null,
			message:
				`Rust+ pairing rejected by the game server (${this.pairing.error}). ${detail} ` +
				"Re-pair this server in the Rust+ mobile app and the bot picks it up automatically.",
		});
		if (this.discordChannel) {
			this.botManager.sendMessageToBoundChannels(
				this.discordChannel,
				`⚠️ ${detail} Re-pair this server in the Rust+ mobile app and the bot will ` +
					"reconnect on its own. Until then it stays idle.",
			);
		}
		this.stopPollingForPairingFailure();
		this.schedulePairingReprobe();
	}

	// The one call a latched bot still makes. It re-arms itself BEFORE probing on
	// purpose: setServerInfo returns early while the latch holds, so scheduling
	// the next tick from there would let the chain die after a single attempt and
	// the bot could never recover without a manual restart. startUp() is also
	// short-circuited while broken, so this timer is the only way back.
	schedulePairingReprobe() {
		this.later(() => {
			if (this.stopped || !this.pairingBroken) return;
			this.schedulePairingReprobe();
			const connected = !!(
				this.rustplus &&
				this.rustplus.websocket &&
				this.rustplus.isConnected()
			);
			if (connected) this.setServerInfo();
		}, RustPlusBot.PAIRING_REPROBE_MS);
	}

	// Everything this bot would otherwise keep spending on a server that refuses
	// every request. Mirrors enterHibernation's releases so there is one shape to
	// reason about, and clears the per-bot intervals on top.
	stopPollingForPairingFailure() {
		if (this.feed) {
			this.botManager.releaseMarkerFeed(this);
			this.feed = null;
		}
		if (this.playerTracker) this.playerTracker.stop();
		if (this.groupTracker) this.groupTracker.stop();
		if (this.deathInterval) {
			clearInterval(this.deathInterval);
			this.deathInterval = null;
		}
		if (this.maintenanceInterval) {
			clearInterval(this.maintenanceInterval);
			this.maintenanceInterval = null;
		}
		if (this.statusInterval) {
			clearInterval(this.statusInterval);
			this.statusInterval = null;
		}
		if (this.wipeCheckTimeout) {
			clearTimeout(this.wipeCheckTimeout);
			this.wipeCheckTimeout = null;
		}
	}

	// The server accepted us again (re-paired, or it changed its mind). startUp()
	// is already idempotent across reconnects, so it is the honest way to rebuild
	// exactly what the failure released.
	exitPairingFailure() {
		if (this.stopped) return;
		// startUp() rebuilds what it can, but not what it no longer holds.
		// stopPollingForPairingFailure RELEASED the marker feed and STOPPED both
		// trackers, and neither returns on its own: startUp only re-subscribes a
		// feed it still has (`if (this.feed)`), and a tracker's stop() is
		// terminal by design — it is what a torn-down bot calls, and start()
		// early-returns forever after it.
		//
		// So a bot that latched and then recovered came back reporting
		// wsConnected=true and pairingRejected=false while having no map markers,
		// no heli/cargo/vending announcements and no BattleMetrics tracking at
		// all, until a human restarted it. exitHibernation has re-acquired the
		// feed since it was written; this path never did.
		if (!this.feed && this.botManager && this.botManager.getMarkerFeed) {
			this.feed = this.botManager.getMarkerFeed(`${this.server}:${this.port}`);
		}
		if (this.playerTracker) this.playerTracker.resume();
		if (this.groupTracker) this.groupTracker.resume();
		// The re-probe's answer IS proof of life, and nothing else has stamped one
		// for as long as the latch held. Without this the stall guard (re-armed the
		// moment pairingBroken clears) would see a stale lastAliveAt and tear the
		// socket down before the first team poll could land.
		this.noteAlive();
		this.log.info("rust+ pairing accepted again - resuming normal polling");
		this.botManager.logChat(this.botId, {
			kind: "system",
			sender: null,
			steamId: null,
			message: "Rust+ pairing accepted again - the bot is back to normal.",
		});
		if (this.discordChannel) {
			this.botManager.sendMessageToBoundChannels(
				this.discordChannel,
				"✅ The game server accepts this bot's Rust+ pairing again. Back to normal.",
			);
		}
		this.startUp();
	}

	// Right after a container start the backend re-pushes bots BEFORE our own
	// backend login has finished, so the first name push can fail soft — retry a
	// few times instead of leaving the dashboard name stale until the next boot.
	pushServerName(attempt = 0) {
		Promise.resolve(
			this.botManager.sendNameUpdate(this.botId, this.serverName),
		).then((ok) => {
			if (ok || attempt >= 3 || this.stopped) return;
			this.later(() => this.pushServerName(attempt + 1), 15000);
		});
	}

	toggleHDeviceDirect(args) {
		const parts = args.split(/\s+/).filter(Boolean);
		if (parts.length === 0) {
			this.sendTeamMessage("Wrong syntax! Use !toggleh [deviceid]");
			return;
		}
		const id = stripQuotes(parts[0]);

		this.rustplus.getEntityInfo(id, (message) => {
			const response = (message && message.response) || {};
			if (response.error && response.error.error === "not_found") {
				this.sendTeamMessage("No device with id " + id + " on this server.");
				return;
			}
			if (!response.entityInfo) {
				this.sendTeamMessage("Couldn't reach device " + id + ", try again.");
				return;
			}

			// proto3 omits false, so an off switch answers without payload.value.
			const isOn =
				!!response.entityInfo.payload &&
				response.entityInfo.payload.value === true;
			this.rustplus.setEntityValue(id, !isOn, (res) => {
				const err = res && res.response && res.response.error;
				if (err) {
					this.sendTeamMessage(
						"Couldn't switch " + id + ": " + err.error,
					);
				}
			});
		});
	}

	// !add <name> [id] (long form !adddevice) — register a paired device under a
	// team-chosen name.
	// The id is optional: without one, the most recent pairing is used (pair the
	// device, then just name it). The id must exist on the server right now, and a
	// name can never point at two ids: re-using a taken name requires !remove first
	// (the pairing/wipe lifecycle depends on the map staying clean). Re-adding a
	// stored id renames it.
	async addDevice(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 1) {
			this.sendTeamMessage(
				"Wrong syntax! Use !add [name] right after pairing, or !add [name] [id]",
			);
			return;
		}
		const name = stripQuotes(parts[0]);
		let id;
		if (parts.length >= 2) {
			id = stripQuotes(parts[1]);
		} else if (this.lastPairedId != null) {
			// A pending pairing only counts while it's recent. Older than the
			// window it's as good as gone — the user who paired it walked away,
			// and silently naming THAT id now would be a surprise.
			const age = Date.now() - this.lastPairedAt;
			if (age > RustPlusBot.PAIRING_FRESH_MS) {
				this.lastPairedId = null;
				this.sendTeamMessage(
					"The last pairing was " +
						Math.round(age / 60000) +
						"m ago - too old to trust. Pair the device again, or use !add [name] [id]",
				);
				return;
			}
			id = this.lastPairedId;
		} else {
			// Covers never-paired AND already-consumed: a successful !add clears
			// the pending id, so a second id-less !add lands here on purpose.
			this.sendTeamMessage(
				"No new pairing to add. Pair a device in-game, then !add [name] - or use !add [name] [id]",
			);
			return;
		}

		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}

		const verdict = classifyDeviceAdd(devices, name, id);
		if (verdict.kind === "invalid-id") {
			this.sendTeamMessage(
				"Device id must be a number - it's in the pairing message.",
			);
			return;
		}
		if (verdict.kind === "conflict") {
			this.sendTeamMessage(
				'A device named "' +
					verdict.existingName +
					'" already exists (id ' +
					verdict.existingId +
					"). Use !remove " +
					verdict.existingName +
					" first to reuse the name.",
			);
			return;
		}
		if (verdict.kind === "unchanged") {
			this.sendTeamMessage('"' + name + '" is already saved with id ' + id + ".");
			return;
		}

		// Catch typos/dead ids at add time: the server itself must know the entity.
		const { notFound } = await this.entityInfoOnce(id);
		if (notFound) {
			this.sendTeamMessage(
				"No device with id " +
					id +
					" exists on this server - check the pairing message.",
			);
			return;
		}

		const saved = await this.botManager.addDevice(this.botId, name, id);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the device right now, try again.");
			return;
		}
		// The pending pairing is consumed by the !add that saved it (explicit-id
		// or defaulted — same device either way). A second id-less !add then
		// answers "no new pairing" instead of silently renaming this one.
		if (this.lastPairedId != null && String(this.lastPairedId) === String(id)) {
			this.lastPairedId = null;
		}
		this.noteDevicesChanged(); // new row on the web panel within a push
		this.sendTeamMessage(
			verdict.kind === "rename"
				? 'Renamed device ' + id + ': "' + verdict.oldName + '" is now "' + name + '".'
				: 'Added "' + name + '" (id ' + id + ").",
		);
	}

	// !remove <name> — drop a stored device, e.g. to reuse its name or after it was
	// replaced in-game (a replacement always pairs under a NEW id).
	async removeDeviceByName(args) {
		const name = stripQuotes((args || "").trim());
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !remove [devicename]");
			return;
		}

		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}

		const found = findDeviceByName(devices, name);
		if (!found) {
			this.sendTeamMessage(
				'No device named "' + name + '". !devices lists what\'s saved.',
			);
			return;
		}

		const removed = await this.botManager.removeDevice(this.botId, found.id);
		if (!removed) {
			this.sendTeamMessage("Couldn't remove the device right now, try again.");
			return;
		}
		this.upkeepAlerted.delete(String(found.id));
		// The backend prunes this id out of whatever group held it, so the groups
		// map changed too — re-read it rather than publishing a stale membership.
		this.noteDevicesChanged();
		this.noteDeviceGroupsChanged();
		this.sendTeamMessage('Removed "' + found.name + '" (id ' + found.id + ").");
	}

	// --- Device groups: !newgroup / !gadd / !gremove / !gdelete / !groups,
	// toggled through !t|!toggle (or the explicit legacy !togglegroup) ---
	// A group toggles as ONE unit: it remembers its own on/off state, and
	// toggling SETS every member to the new state (never flips members
	// individually), so mixed switches converge instead of swapping.

	async fetchDeviceGroups() {
		try {
			return await this.botManager.getDeviceGroups(this.botId);
		} catch (err) {
			return undefined;
		}
	}

	// !newgroup <name>
	async createDeviceGroup(args) {
		const name = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !newgroup [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupCreate(groups, name);
		if (verdict.kind === "invalid-name") {
			this.sendTeamMessage(
				"Group names: letters/numbers/-/_ only, max 20 chars, no spaces.",
			);
			return;
		}
		if (verdict.kind === "exists") {
			this.sendTeamMessage(
				'Group "' + verdict.existingName + '" already exists. !gadd ' +
					verdict.existingName +
					" [devicename] to add switches.",
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Created group "' + name + '". Add switches: !gadd ' + name + " [devicename]",
		);
	}

	// !gadd <group> <device> (long form !groupadd)
	async addDeviceToGroup(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 2) {
			this.sendTeamMessage("Wrong syntax! Use !gadd [groupname] [devicename]");
			return;
		}
		const groupQuery = stripQuotes(parts[0]);
		const deviceQuery = stripQuotes(parts[1]);
		const groups = await this.fetchDeviceGroups();
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = undefined;
		}
		if (groups === undefined || devices === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupAdd(groups, devices, groupQuery, deviceQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage(
				'No group named "' + groupQuery + '". Create it: !newgroup ' + groupQuery,
			);
			return;
		}
		if (verdict.kind === "no-device") {
			this.sendTeamMessage(
				'No device named "' + deviceQuery + '". !devices lists what\'s saved.',
			);
			return;
		}
		if (verdict.kind === "already") {
			this.sendTeamMessage(
				'"' + verdict.device.name + '" is already in group "' + verdict.groupName + '".',
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		// A device lives in exactly one group, so say so when this took it out
		// of another — otherwise the old group silently loses a member.
		this.sendTeamMessage(
			'Added "' +
				verdict.device.name +
				'" to group "' +
				verdict.groupName +
				'" (' +
				verdict.groups[verdict.groupName].devices.length +
				" devices)" +
				(verdict.movedFrom ? ' - moved out of "' + verdict.movedFrom + '".' : "."),
		);
	}

	// !gremove <group> <device> — take one device out of a group. The device
	// itself stays paired/saved.
	async removeDeviceFromGroup(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length < 2) {
			this.sendTeamMessage("Wrong syntax! Use !gremove [groupname] [devicename]");
			return;
		}
		const groupQuery = stripQuotes(parts[0]);
		const deviceQuery = stripQuotes(parts[1]);
		const groups = await this.fetchDeviceGroups();
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = undefined;
		}
		if (groups === undefined || devices === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupRemove(groups, devices, groupQuery, deviceQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage('No group named "' + groupQuery + '". !groups lists them.');
			return;
		}
		if (verdict.kind === "no-device") {
			this.sendTeamMessage(
				'No device named "' + deviceQuery + '". !devices lists what\'s saved.',
			);
			return;
		}
		if (verdict.kind === "not-member") {
			this.sendTeamMessage(
				'"' + verdict.device.name + '" is not in group "' + verdict.groupName + '".',
			);
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Removed "' +
				verdict.device.name +
				'" from group "' +
				verdict.groupName +
				'" (' +
				verdict.groups[verdict.groupName].devices.length +
				" devices left).",
		);
	}

	// !gdelete <group> — drop the whole group; its devices stay paired/saved.
	async deleteDeviceGroup(args) {
		const name = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !gdelete [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupDelete(groups, name);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage('No group named "' + name + '". !groups lists them.');
			return;
		}
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the change right now, try again.");
			return;
		}
		this.noteDeviceGroupsChanged(verdict.groups);
		this.sendTeamMessage(
			'Deleted group "' +
				verdict.groupName +
				'" - its ' +
				verdict.memberCount +
				" devices stay saved.",
		);
	}

	// !t / !toggle <name> — ONE toggle for devices and groups: whatever the name
	// resolves to gets flipped. On a name that is both, the device wins (that's
	// what plain !toggle always meant); !togglegroup still addresses the group
	// explicitly for that corner.
	async toggleAny(args) {
		const query = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!query) {
			this.sendTeamMessage("Wrong syntax! Use !t [device or group]");
			return;
		}
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}
		if (findDeviceByName(devices, query)) return this.toggleDevice(query);
		const groups = await this.fetchDeviceGroups();
		if (findGroupByName(groups, query)) return this.toggleDeviceGroup(query);
		if (devices == null && groups === undefined) {
			this.sendTeamMessage("Couldn't load devices right now, try again.");
			return;
		}
		this.sendTeamMessage(
			'No device or group named "' + query + '". !devices and !groups list what exists.',
		);
	}

	// !togglegroup <group> — flip the group's own state, then SET every member.
	async toggleDeviceGroup(args) {
		const groupQuery = stripQuotes((args || "").trim().split(/\s+/)[0] || "");
		if (!groupQuery) {
			this.sendTeamMessage("Wrong syntax! Use !togglegroup [groupname]");
			return;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const verdict = classifyGroupToggle(groups, groupQuery);
		if (verdict.kind === "no-group") {
			this.sendTeamMessage(
				'No group named "' + groupQuery + '". !groups lists them.',
			);
			return;
		}
		if (verdict.kind === "empty") {
			this.sendTeamMessage(
				'Group "' + verdict.groupName + '" has no devices yet. !gadd ' +
					verdict.groupName +
					" [devicename]",
			);
			return;
		}
		// Persist the group's state FIRST — it's the group's own switch and must
		// flip even if some members are unreachable right now.
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) {
			this.sendTeamMessage("Couldn't save the group state right now, try again.");
			return;
		}
		// The group's own switch flipped: publish it (and the members' new value)
		// so the web panel doesn't sit a minute behind an in-game !t.
		this.noteDeviceGroupsChanged(verdict.groups);
		const results = await Promise.all(
			verdict.members.map(async (id) => {
				const resp = await this.rpRequest((cb) =>
					this.rustplus.setEntityValue(id, verdict.newState, cb),
				);
				const err = resp && resp.response && resp.response.error;
				const ok = !!resp && !err;
				if (ok) this.noteDeviceValue(id, verdict.newState);
				return ok;
			}),
		);
		const okCount = results.filter(Boolean).length;
		const failed = results.length - okCount;
		this.sendTeamMessage(
			'Group "' +
				verdict.groupName +
				'" is now ' +
				(verdict.newState ? "ON" : "OFF") +
				" - " +
				okCount +
				" set" +
				(failed > 0 ? ", " + failed + " unreachable" : "") +
				".",
		);
	}

	// !groups — list all groups with their state and size.
	async listDeviceGroups() {
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) {
			this.sendTeamMessage("Couldn't load groups right now, try again.");
			return;
		}
		const entries = Object.entries(groups || {});
		if (entries.length === 0) {
			this.sendTeamMessage("No groups yet. Create one: !newgroup [groupname]");
			return;
		}
		this.sendTeamMessage(
			"Groups: " +
				entries
					.map(
						([name, g]) =>
							name +
							" [" +
							(g && g.on ? "ON" : "OFF") +
							", " +
							((g && g.devices) || []).length +
							"]",
					)
					.join(", "),
		);
	}

	// !devices — list everything saved for this bot.
	async listDevices() {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}
		const entries = devices ? Object.entries(devices) : [];
		if (entries.length === 0) {
			this.sendTeamMessage(
				"No devices saved. Pair one in-game, then !add [name].",
			);
			return;
		}
		this.sendTeamMessage(
			"Devices: " + entries.map(([id, name]) => name + " (" + id + ")").join(", "),
		);
	}

	toggleDevice(args) {
		const parts = (args || "").split(/\s+/).filter(Boolean);
		if (parts.length === 0) {
			this.sendTeamMessage("Wrong syntax! Use !toggle [devicename]");
			return;
		}
		const query = stripQuotes(parts[0]);

		this.botManager
			.getDevices(this.botId)
			.then((devices) => {
				const found = findDeviceByName(devices, query);
				if (!found) {
					this.sendTeamMessage(
						'No device named "' + query + '". !devices lists what\'s saved.',
					);
					return;
				}

				this.rustplus.getEntityInfo(found.id, (message) => {
					const response = (message && message.response) || {};
					if (response.error && response.error.error === "not_found") {
						// Destroyed/picked up — a replacement pairs under a new id, so the
						// stored entry is dead; drop it right away instead of waiting for
						// the 10-min maintenance pass.
						this.botManager
							.removeDevice(this.botId, found.id)
							.then((removed) => {
								if (removed) this.upkeepAlerted.delete(String(found.id));
								this.sendTeamMessage(
									'"' +
										found.name +
										'" no longer exists in game' +
										(removed ? " - removed it from the list" : "") +
										". Pair the replacement and !add it again.",
								);
							});
						return;
					}
					if (!response.entityInfo) {
						this.sendTeamMessage(
							'Couldn\'t reach "' + found.name + '", try again.',
						);
						return;
					}

					// proto3 omits false, so an off switch answers without payload.value.
					const isOn =
						!!response.entityInfo.payload &&
						response.entityInfo.payload.value === true;
					this.rustplus.setEntityValue(found.id, !isOn, (res) => {
						const err = res && res.response && res.response.error;
						if (err) {
							this.sendTeamMessage(
								'Couldn\'t switch "' + found.name + '": ' + err.error,
							);
							return;
						}
						this.noteDeviceValue(found.id, !isOn);
						this.sendTeamMessage(
							found.name + " is now turned " + (isOn ? "off" : "on"),
						);
					});
				});
			})
			.catch(() => {
				this.sendTeamMessage("Device lookup failed, try again.");
			});
	}

	// Terminal teardown. After this the bot must hold NOTHING live: no socket, no
	// interval, no pending retry, no poll. Anything left behind is a zombie that keeps
	// waking up, keeps a dead bot's whole object graph in memory, and (if it ever
	// reached the network again) would double up on whatever the replacement instance
	// is doing. `stopped` goes first so any callback already queued this tick bails out.
	stop() {
		if (this.stopped) return;
		this.stopped = true;

		// The tracker's 60s poll was NEVER stopped — playerTracker.stop() existed but had
		// no caller. Every stopped or re-paired bot left one running forever, pinning the
		// bot it belonged to in memory. (Its poll early-returns on a dead socket, so it
		// wasn't calling BattleMetrics — but nothing about that was on purpose.)
		if (this.playerTracker) this.playerTracker.stop();
		if (this.groupTracker) this.groupTracker.stop();

		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();

		if (this.feed) {
			if (this.botManager && this.botManager.releaseMarkerFeed) {
				this.botManager.releaseMarkerFeed(this);
			} else {
				this.feed.unsubscribe(this);
			}
		}

		if (this.deathInterval) {
			clearInterval(this.deathInterval);
			this.deathInterval = null;
		}

		if (this.connectionInterval) {
			clearInterval(this.connectionInterval);
			this.connectionInterval = null;
		}

		if (this.connectionTimeout) {
			clearTimeout(this.connectionTimeout);
			this.connectionTimeout = null;
		}

		if (this.maintenanceInterval) {
			clearInterval(this.maintenanceInterval);
			this.maintenanceInterval = null;
		}

		if (this.wipeCheckTimeout) {
			clearTimeout(this.wipeCheckTimeout);
			this.wipeCheckTimeout = null;
		}

		if (this.watchReloadTimer) {
			clearTimeout(this.watchReloadTimer);
			this.watchReloadTimer = null;
		}

		if (this.statusInterval) {
			clearInterval(this.statusInterval);
			this.statusInterval = null;
		}

		this.cleanupRustplusInstance();
		this.log.info("stopped");
	}

	handleTeamCommands() {
		if (!this.rustplus) return;
		// ONE listener per RustPlus instance.
		//
		// startUp() runs on every reconnect, and a reconnect builds a new
		// RustPlus, so attaching there is right for that case. Pairing recovery
		// is the case it was wrong for: the latch deliberately keeps the SAME
		// socket alive (keepConAlive returns early while pairingBroken, and the
		// teardown never touches the socket), so exitPairingFailure -> startUp
		// stacked a second listener on the same emitter, and nothing removed the
		// first. Every break-and-recover cycle added one more.
		//
		// The result was every team line handled twice: `!toggle door` ran two
		// read-then-invert flips that race and can land back where they started,
		// each player line got two chat-log rows and two Discord posts, and the
		// bot's own replies mis-classified on the second pass — consumeBotEcho is
		// one-shot — so its own lines came back as PLAYER rows mirrored to
		// Discord under the owner's name.
		if (this.teamCommandsBoundTo === this.rustplus) return;
		this.teamCommandsBoundTo = this.rustplus;
		// Broadcasts arrive on the library's own EventEmitter, so an exception in
		// here (a command handler, the Discord mirror, the chat-log push) escapes
		// to the process. Contained per message: a broken !command answers nothing
		// and logs a stack, rather than dropping every bot in the fleet.
		this.rustplus.on("message", (message) => {
			if (message.broadcast && message.broadcast.teamMessage) {
				this.guard("team message handler", () =>
					this.RustCommandHandler.handleTeamMessage(message, this.discordChannel),
				);
			}
		});
	}

	// The one place bytes leave for team chat. Drops (with a log line) instead of
	// throwing when the socket is down, suppresses an identical line inside the
	// duplicate window (the server silently drops those — they look "refused"),
	// and always captures the server's verdict so a real refusal is visible in
	// the logs. Returns true only if the message was actually handed to the socket.
	static DUPLICATE_SEND_WINDOW_MS = 5000;

	_sendRaw(text, callback, opts) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			this.log.warn("chat send skipped (disconnected):", JSON.stringify(text));
			return false;
		}
		if (!shouldSend(this.outboundSent, text, Date.now(), RustPlusBot.DUPLICATE_SEND_WINDOW_MS)) {
			this.log.info("chat send skipped (duplicate within 5s):", JSON.stringify(text));
			return false;
		}
		// Every response feeds the mute detector, whoever supplied the callback —
		// the tracker's replies must count the same as announcements, or a muted
		// server would only be half-noticed.
		const mirrorOnReject = !!(opts && opts.mirrorOnReject);
		const cb = (resp) => {
			const err = resp && resp.response && resp.response.error;
			this.guard("chat send verdict", () =>
				this.noteChatSendResult(!err, text, mirrorOnReject),
			);
			if (err && !callback) {
				this.log.warn(
					"chat send rejected:",
					JSON.stringify(err),
					"text:",
					JSON.stringify(text),
				);
			}
			if (callback) callback(resp);
		};
		try {
			this.rustplus.sendTeamMessage(text, cb);
			return true;
		} catch (err) {
			this.log.error("chat send failed:", err.message, "text:", JSON.stringify(text));
			return false;
		}
	}

	// The in-game name the bot sends under (the paired account) — that's whose
	// offline-ness gets bot chat blocked on servers that do that. Read from the
	// last team poll; null until one landed.
	identityName() {
		const members =
			(this.teamInfo && this.teamInfo.members) || [];
		const me = members.find(
			(m) => m && m.steamId && String(m.steamId) === String(this.playerId),
		);
		return me ? me.name : null;
	}

	// A send verdict came back. Rejections beyond the first flip the bot into
	// "muted by server": one explanatory notice to the bound Discord channel +
	// an admin-log system row, then every refused ANNOUNCEMENT mirrors to
	// Discord (its normal mirror rides the in-game echo, which a rejected send
	// never produces — without this the mute made Discord go dark too). Any
	// accepted send ends the mute; the attempts themselves are the probe.
	noteChatSendResult(ok, text, mirrorOnReject) {
		const { next, event } = stepChatSend(this.chatMute, ok, Date.now());
		this.chatMute = next;

		if (!ok && next.active && mirrorOnReject && this.discordChannel) {
			// Plain, like its echo-mirror would have been — the notice below is
			// what tells the channel why lines are arriving this way.
			this.botManager.sendMessageToBoundChannels(this.discordChannel, text);
		}

		if (event === "muted") {
			const who = this.identityName();
			const why = who
				? `this server appears to block team chat while ${who} (the account the bot is paired through) is offline`
				: "some servers block team chat while the paired account is offline";
			this.log.warn(
				`server is REFUSING bot chat (message_not_sent x${next.rejects}) - ${why}`,
			);
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: `game server started refusing bot chat (message_not_sent) - ${why}`,
			});
			if (this.discordChannel) {
				this.botManager.sendMessageToBoundChannels(
					this.discordChannel,
					`⚠️ ${this.serverName !== "undefined" ? this.serverName : "The server"} is refusing the bot's team-chat messages - ${why}. ` +
						"Bot announcements will be mirrored here until in-game chat works again.",
				);
			}
		}
		if (event === "unmuted") {
			this.log.info("server accepts bot chat again - mute lifted");
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: "game server accepts bot chat again",
			});
			if (this.discordChannel) {
				this.botManager.sendMessageToBoundChannels(
					this.discordChannel,
					"✅ In-game chat is accepted again - announcements are back in team chat.",
				);
			}
		}
	}

	sendTeamMessage(message, callback) {
		// The server truncates past 128 chars (silently — response still "ok"), so long
		// lines go out as word-boundary chunks. Each chunk echoes separately, so each
		// is remembered (only if it really went out) for the "BOT" labelling — the bot
		// shares the owner's Steam identity, echoes can't be told apart by steamId.
		let sent = false;
		for (const text of splitForChat(sanitizeForChat(message))) {
			// mirrorOnReject: announcements/replies a muted server refuses still
			// reach the bound Discord channel. replyDual/relay paths opt out —
			// they already put their own copy on Discord.
			if (this._sendRaw(text, callback, { mirrorOnReject: true })) {
				this.botSends.remember(text);
				sent = true;
			}
		}
		// Bot lines land in the admin chat log at SEND time (their echoes are
		// consumed for mirror labelling and never logged) — one row per message,
		// pre-sanitize text, none for duplicate-window/disconnected drops.
		if (sent) {
			this.botManager.logChat(this.botId, {
				kind: "bot",
				sender: null,
				steamId: null,
				message,
			});
		}
	}

	// Reply to a command/tracker action on both surfaces with surface-appropriate text.
	// In-game gets `gameText` ASCII-sanitized (Rust drops non-ASCII chat) and its echo's
	// Discord mirror is suppressed, so we can post `discordText` to the bound channel
	// verbatim — Discord renders Unicode (real player names) fine and can carry a longer,
	// richer variant. Pass discordText=null to skip Discord; gameText=null to skip in-game.
	replyDual(gameText, discordText, callback) {
		let gameSent = false;
		if (gameText != null) {
			// Suppress these lines' mirror — Discord receives discordText below, unfiltered.
			for (const text of splitForChat(sanitizeForChat(gameText))) {
				if (this._sendRaw(text, callback)) {
					this.relaySends.remember(text);
					gameSent = true;
				}
			}
		}
		const discordPosts = discordText != null && this.discordChannel;
		if (discordPosts) {
			// No "BOT:" label — on Discord the line already appears under the bot's
			// own author name; only player lines need a "<name>:" prefix.
			this.botManager.sendMessageToBoundChannels(
				this.discordChannel,
				discordText,
			);
		}
		// ONE admin-log row per dual reply. The game half's echo classifies as a
		// relay and is never logged, so this is the only place a dual reply is
		// recorded. Log the variant that was actually delivered: the richer
		// Unicode discordText when Discord got it, else the in-game gameText.
		if (gameSent || discordPosts) {
			this.botManager.logChat(this.botId, {
				kind: "bot",
				sender: null,
				steamId: null,
				message: discordPosts ? discordText : gameText,
			});
		}
	}

	// Relay a plain Discord message into the in-game team chat as "<user>: <text>".
	// Remembered (as a relay, not a bot line) so the mirror-back drops it instead of
	// echoing Discord → Discord, and it doesn't read as "BOT".
	relayChatToGame(discordUser, text) {
		for (const line of splitForChat(sanitizeForChat(`${discordUser}: ${text}`))) {
			if (this._sendRaw(line)) this.relaySends.remember(line);
		}
	}

	// True (and forgets it) if `content` is a line we just relayed from Discord, so
	// the team-chat→Discord mirror can drop it instead of echoing Discord to Discord.
	consumeRelayedEcho(content) {
		return this.relaySends.consume(content);
	}

	// True (and forgets it) if `content` is a line the bot itself sent (a command reply
	// or event alert), so the mirror labels it "BOT". A line the owner typed won't match.
	consumeBotEcho(content) {
		return this.botSends.consume(content);
	}

	// Player tracking (BattleMetrics) — see tracking/PlayerTracker.js
	trackPlayer(args) {
		this.playerTracker.track(args);
	}

	trackPlayerById(args) {
		this.playerTracker.trackById(args);
	}

	untrackPlayer(args) {
		this.playerTracker.untrack(args);
	}

	wipeInfo(args) {
		this.playerTracker.wipe();
	}

	listTracked() {
		this.playerTracker.list();
	}

	// !online [name] — is a tracked player (flat list or track-group member)
	// on the server right now? Returns the promise so tests can await it;
	// dispatch fires and forgets like every other command.
	trackedOnline(args) {
		return this.playerTracker.onlineStatus(args);
	}

	// ---- Track groups (the dashboard's "tracked teams") from team chat. ----
	// GroupTracker owns the logic — these wrappers parse chat args and render
	// its status objects into chat, exactly like the web panel renders them.
	// Name-bearing replies go through playerTracker.reply (dual-surface, so
	// Unicode player names render on Discord).

	// Case-insensitive group lookup: groups are keyed by their exact grid name
	// ("F5"), but nobody owes the chat the right capitalization.
	resolveTrackGroupName(name) {
		const groups = this.groupTracker && this.groupTracker.groups;
		if (!groups) return null;
		if (groups.has(name)) return name;
		const q = String(name).toLowerCase();
		for (const key of groups.keys()) {
			if (key.toLowerCase() === q) return key;
		}
		return null;
	}

	// !tgnew [grid] — place a track group at a grid cell ("F5"), or, with no
	// argument, at the SENDER's current position (stand at the base you want
	// watched). The sender is matched against the team roster by name — a
	// Discord-issued !tgnew has no position and gets pointed at the grid form.
	createTrackGroup(args, sender) {
		const arg = (args || "").trim();
		let point = null;
		if (arg) {
			const mapSize = this.serverInfo && this.serverInfo.mapSize;
			point = parseGridRef(arg, mapSize);
			if (!point) {
				this.sendTeamMessage(
					`No grid cell "${arg}" on this map. Use !tgnew [grid] (like !tgnew F5), or bare !tgnew to use your own position.`,
				);
				return;
			}
		} else {
			const me =
				this.teamInfo && this.teamInfo.members && sender
					? this.teamInfo.members.find((m) => m.name === sender && m.isOnline)
					: null;
			if (!me || !(me.x || me.y)) {
				this.sendTeamMessage(
					"Can't read your position - use !tgnew [grid] instead (like !tgnew F5).",
				);
				return;
			}
			point = { x: me.x, y: me.y };
		}
		const res = this.groupTracker.addGroup(point.x, point.y);
		if (res.error === "no-map") {
			this.sendTeamMessage("Server info isn't loaded yet - try again in a moment.");
			return;
		}
		if (res.error === "too-many") {
			this.sendTeamMessage(
				`Track group limit reached (${res.limit}). Delete one with !tgdelete [name] first.`,
			);
			return;
		}
		if (res.error) {
			this.sendTeamMessage("That spot is outside the map - can't place a group there.");
			return;
		}
		this.sendTeamMessage(
			`Track group ${res.name} created. Add players with !tgadd ${res.name} [name or BM id].`,
		);
	}

	// !tgadd <group> <name|id> — same tiered lookup the web panel uses
	// (online-roster name resolution; offline players only by BM id).
	async addTrackGroupMember(args) {
		const parts = (args || "").trim().split(/\s+/);
		const groupArg = parts.shift() || "";
		const query = parts.join(" ").trim();
		if (!groupArg || !query) {
			this.sendTeamMessage("Wrong syntax! Use !tgadd [group] [name or BM id]");
			return;
		}
		const group = this.resolveTrackGroupName(groupArg);
		if (!group) {
			this.sendTeamMessage(
				`No track group "${groupArg}". !tgnew creates one, !tgroups lists them.`,
			);
			return;
		}
		const res = await this.groupTracker.addMember(group, query);
		const reply = (game, discord) => this.playerTracker.reply(game, discord);
		switch (res.status) {
			case "added": {
				const m = res.member;
				reply(`Added ${m.name} (${m.bmId}) to ${group}, currently ${m.online ? "online" : "offline"}.`);
				break;
			}
			case "exists":
				reply(`${res.member.name} is already in ${group}.`);
				break;
			case "candidates": {
				const line = (c) => `${c.name} (${c.id})`;
				reply(
					`Multiple online players match - re-run with the id, !tgadd ${group} [id]: ${res.candidates.slice(0, 5).map(line).join(", ")}`,
					`Multiple online players match - re-run with the id (!tgadd ${group} [id]):\n${res.candidates.map(line).join("\n")}`,
				);
				break;
			}
			case "not-online":
				reply(
					`No online player matching "${query}". Offline players go by BM id: !tgadd ${group} [id].`,
				);
				break;
			case "group-full":
				reply(
					`${group} is full (${res.limit} players). Remove someone with !tgremove ${group} [name] first.`,
				);
				break;
			case "not-found":
				reply(`No BattleMetrics player with id ${query}.`);
				break;
			case "blocked":
				reply(res.detail || this.playerTracker.blockedReplyText());
				break;
			case "no-bm-server":
				reply("This server isn't on BattleMetrics (or hides players) - can't track here.");
				break;
			default:
				reply("BattleMetrics lookup failed, try again.");
		}
	}

	// !tgremove <group> <name|id> — exact id/name first, then substring.
	removeTrackGroupMember(args) {
		const parts = (args || "").trim().split(/\s+/);
		const groupArg = parts.shift() || "";
		const query = parts.join(" ").trim();
		if (!groupArg || !query) {
			this.sendTeamMessage("Wrong syntax! Use !tgremove [group] [name or BM id]");
			return;
		}
		const group = this.resolveTrackGroupName(groupArg);
		if (!group) {
			this.sendTeamMessage(
				`No track group "${groupArg}". !tgroups lists the existing ones.`,
			);
			return;
		}
		const members = this.groupTracker.groups.get(group).members;
		const q = query.toLowerCase();
		let found = null;
		for (const [id, m] of members) {
			if (id === query || String(m.name || "").toLowerCase() === q) {
				found = { id, name: m.name };
				break;
			}
			if (!found && String(m.name || "").toLowerCase().includes(q)) {
				found = { id, name: m.name };
			}
		}
		if (!found) {
			this.playerTracker.reply(`Nobody matching "${query}" in ${group}.`);
			return;
		}
		this.groupTracker.removeMember(group, found.id);
		this.playerTracker.reply(`Removed ${found.name || found.id} from ${group}.`);
	}

	// !tgdelete <group> — members stay tracked nowhere (the group WAS their
	// tracking); the flat !track list is untouched.
	deleteTrackGroup(args) {
		const name = (args || "").trim();
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !tgdelete [group]");
			return;
		}
		const group = this.resolveTrackGroupName(name);
		if (!group || !this.groupTracker.deleteGroup(group)) {
			this.sendTeamMessage(`No track group "${name}".`);
			return;
		}
		this.sendTeamMessage(`Track group ${group} deleted.`);
	}

	// !tgroups — every track group with its online count, online names listed.
	listTrackGroups() {
		const groups = this.groupTracker && this.groupTracker.groups;
		if (!groups || groups.size === 0) {
			this.sendTeamMessage(
				"No track groups. !tgnew [grid] places one (or + Group on the web map).",
			);
			return;
		}
		const lines = [];
		groups.forEach((g, name) => {
			const members = [...g.members.values()];
			const on = members.filter((m) => m.online);
			let part = `${name} ${on.length}/${members.length} on`;
			if (on.length) part += ` (${on.map((m) => m.name).join(", ")})`;
			lines.push(part);
		});
		this.playerTracker.reply(lines.join(" | "), lines.join("\n"));
	}

	// Hand team lead to another teammate. Rust only lets the current leader
	// promote, and the request goes out under the bot's identity — so this only
	// works while the bot itself is the team leader.
	promoteToLeader(args) {
		const targetName = (args || "").trim();
		if (!targetName) {
			this.sendTeamMessage('Wrong syntax! Use !promote "playername"');
			return;
		}

		this.rustplus.getTeamInfo((msg) => {
			const teamInfo = msg.response && msg.response.teamInfo;
			if (!teamInfo) {
				this.sendTeamMessage("Couldn't read team info, try again.");
				return;
			}

			const botIsLeader =
				teamInfo.leaderSteamId &&
				teamInfo.leaderSteamId.toString() === String(this.playerId);
			if (!botIsLeader) {
				this.sendTeamMessage(
					"Can't give lead because the bot owner isn't the team owner.",
				);
				return;
			}

			const target = targetName.toLowerCase();
			const member =
				teamInfo.members.find((m) => m.name.toLowerCase() === target) ||
				teamInfo.members.find((m) => m.name.toLowerCase().includes(target));

			if (!member) {
				this.sendTeamMessage('Player "' + targetName + '" is not in the team.');
				return;
			}

			if (member.steamId.toString() === teamInfo.leaderSteamId.toString()) {
				this.sendTeamMessage(member.name + " is already team leader.");
				return;
			}

			this.rustplus.sendRequest(
				{ promoteToLeader: { steamId: member.steamId } },
				(response) => {
					if (response.response && response.response.error) {
						this.sendTeamMessage(
							"Failed to give lead: " + response.response.error.error,
						);
					} else {
						this.sendTeamMessage("Gave team lead to " + member.name + ".");
						this.teamInfo = teamInfo;
					}
				},
			);
		});
	}

	// Event history for these lives in the shared per-server feed — a bot
	// started mid-heli inherits it from whichever bot saw the spawn.
	heliInfo() {
		if (!this.feed || this.feed.lastHeli == 0) {
			this.sendTeamMessage("Patrol Helicopter hasnt been seen yet.");
		} else {
			if (this.feed.heliMarker) {
				this.sendTeamMessage(
					"Patrol helicopter is currently in " +
						this.mapCoords(this.feed.heliMarker),
				);
			} else {
				if (this.feed.heliLeft) {
					let minutes = Math.floor((Date.now() - this.feed.heliLeft) / 1000 / 60);
					this.sendTeamMessage("Last Heli left " + minutes + " minutes ago.");
					return;
				}
				let minutes = Math.floor((Date.now() - this.feed.lastHeli) / 1000 / 60);
				this.sendTeamMessage("Last heli spawned " + minutes + " minutes ago.");
			}
		}
	}

	cargoInfo() {
		if (!this.feed || !this.feed.lastCargo) {
			this.sendTeamMessage("Cargo hasnt been seen yet.");
		} else {
			if (this.feed.cargoMarker) {
				this.sendTeamMessage(
					"Cargo is currently in " + this.mapCoords(this.feed.cargoMarker),
				);
			} else {
				if (this.feed.cargoLeft) {
					let minutes = Math.floor((Date.now() - this.feed.cargoLeft) / 1000 / 60);
					this.sendTeamMessage("Last Cargo left " + minutes + " minutes ago.");
					return;
				}
				let minutes = Math.floor((Date.now() - this.feed.lastCargo) / 1000 / 60);
				this.sendTeamMessage("Cargo spawned " + minutes + " minutes ago.");
			}
		}
	}

	largeInfo() {
		if (this.feed && this.feed.lastLarge) {
			let minutes = Math.floor((Date.now() - this.feed.lastLarge) / 1000 / 60);
			this.sendTeamMessage("Last Large called " + minutes + " minutes ago.");
		} else {
			this.sendTeamMessage("Large hasnt been called yet");
		}
	}

	smallInfo() {
		if (this.feed && this.feed.lastSmall) {
			let minutes = Math.floor((Date.now() - this.feed.lastSmall) / 1000 / 60);
			this.sendTeamMessage("Last Small called " + minutes + " minutes ago.");
		} else {
			this.sendTeamMessage("Small hasnt been called yet");
		}
	}

	// The shared feed's fan-out: render this server-global event into THIS
	// team's chat (coords use this bot's own serverInfo).
	onFeedEvent({ kind, marker }) {
		if (kind === "vending") {
			this.sendTeamMessage("New Vendy placed in " + this.mapCoords(marker));
		}
		if (kind === "heli") {
			this.sendTeamMessage("Heli spawned in " + this.mapCoords(marker));
		}
		if (kind === "cargo") {
			this.sendTeamMessage("Cargo spawned in " + this.mapCoords(marker));
		}
		if (kind === "large-called") {
			this.sendTeamMessage("Large rig getting called.");
		}
		if (kind === "small-called") {
			this.sendTeamMessage("Small rig getting called.");
		}
		// Timed follow-ups from the feed (no Rust event exists for either — see
		// MarkerFeed.scheduleLoot): the rig's locked crate finished its unlock
		// timer, or the heli crash fire burned out.
		if (kind === "large-lootable") {
			this.sendTeamMessage("Large Oil crate is now lootable.");
		}
		if (kind === "small-lootable") {
			this.sendTeamMessage("Small Oil crate is now lootable.");
		}
		if (kind === "heli-lootable") {
			this.sendTeamMessage("Heli crates are now lootable.");
		}
		if (kind === "heli-down") {
			// There is no real "shot down" event — we only see the marker vanish.
			// An untaken heli times out by flying off the map edge before
			// despawning, so a vanish OUTSIDE the playable square is a despawn,
			// not a kill.
			if (
				marker &&
				this.serverInfo &&
				isOffMap(marker, this.serverInfo.mapSize)
			) {
				this.sendTeamMessage("Patrol Helicopter despawned.");
			} else {
				this.sendTeamMessage(
					"Patrol Helicopter down in " + this.mapCoords(marker),
				);
			}
		}
		if (kind === "cargo-left") {
			this.sendTeamMessage("Cargo left.");
		}
		if (kind === "deepsea") {
			// Burst of ocean vendys coalesced by the feed (see flushOffMapVendys).
			this.sendTeamMessage(
				"Deepsea has spawned in " + this.mapCoords(marker) + ".",
			);
		}
		if (kind === "deepsea-gone") {
			// The event's machines all despawned — same sector as the spawn line.
			this.sendTeamMessage(
				marker
					? "Deepsea in " + this.mapCoords(marker) + " has closed."
					: "Deepsea has closed.",
			);
		}
		if (kind === "server-restart") {
			// Admin-log only — the restart is server-side housekeeping, not team
			// news (the team just lived through the disconnect themselves).
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: "Server restarted (all map entities re-registered)",
			});
		}
	}

	// Per-tick marker snapshot (type-1 filtered) — this bot's own watch list.
	onFeedMarkers(markers) {
		this.checkWatchedItems(markers);
	}

	// Feed detected a server-restart id reshuffle: every `markerId|itemId` key in
	// watchSeen is stale. Re-key against the new snapshot WITHOUT announcing, or
	// every watched listing on the map would re-post as freshly stocked.
	onFeedReseed(markers) {
		const { nextSeen } = diffWatchedListings(
			markers,
			new Set(this.watchedItems.keys()),
			this.watchSeen,
		);
		this.watchSeen = nextSeen;
	}

	// Team-death polling stays PER BOT (each bot watches its own team). 1.5s
	// cadence, matched to MarkerFeed.TICK_MS — together the two polls are the
	// bot's whole idle token drain (see apiLedger.js), and 1s each ran at 67%
	// of the server's sustained refill. While hibernating the same interval
	// only fires the poll once a minute — it stays armed because it IS the
	// wake sensor (the first teammate seen online again ends hibernation).
	static HIBERNATE_TEAM_POLL_MS = 60000;

	startDeathChecker() {
		if (this.deathInterval) clearInterval(this.deathInterval);
		this.deathInterval = this.guardedInterval(
			"team poll",
			() => {
				if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
					return;
				}
				if (
					this.hibernating &&
					Date.now() - this.lastTeamPollAt < RustPlusBot.HIBERNATE_TEAM_POLL_MS
				) {
					return;
				}
				this.lastTeamPollAt = Date.now();
				this.playerDiedCheck();
			},
			1500,
		);
	}

	getItemIdbyName(itemName) {
		// Fuzzy: exact name still wins, then alias / prefix / substring / closest-match
		// so `sulf` -> Sulfur, `ak`/`rifle` -> Assault Rifle, typos resolve, gibberish
		// -> null. See rustplus/itemMatcher.js.
		return matchItemId(this.allItems, itemName);
	}

	getPaymentId(payment) {
		const item = this.paymentItems.find(
			(obj) => obj.name.toLowerCase() === payment.toLowerCase(),
		);
		return item ? item.itemId : null;
	}

	// Reverse lookup for a currency/item id → display name. Shop currencies can be
	// any item, so check the full item table first, then the payment shorthands.
	getItemNameById(itemId) {
		const item = this.allItems.find((obj) => obj.itemId == itemId);
		if (item) return item.itemName;
		const payment = this.paymentItems.find((obj) => obj.itemId == itemId);
		return payment ? payment.name : "unknown";
	}

	handlePlayerDeath(player) {
		this.sendTeamMessage(player.name + " died in " + this.mapCoords(player));
	}

	playerDiedCheck() {
		this.rustplus.getTeamInfo((msg) => {
			// Any answer at all (even an error response) proves the link is alive —
			// the stall guard in keepConAlive() feeds on this poll's heartbeat.
			this.noteAlive();
			if (msg.response.teamInfo) {
				this.trackTeamTimes(msg.response.teamInfo.members);
				this.maintainTeamLastOnline(msg.response.teamInfo.members);
				// Hibernation rides this poll — BEFORE the first-read early-return,
				// so the sleep/wake decision also runs on the first poll after a
				// (re)connect (that's the boot-restore and the reconnect-wake case).
				this.stepHibernationState(
					msg.response.teamInfo.members.some((m) => m.isOnline),
				);
				if (!this.teamInfo) {
					// First read: adopt state silently (no baseline to diff against).
					this.teamInfo = msg.response.teamInfo;
					return;
				}
				for (let member of msg.response.teamInfo.members) {
					if (
						!member.isAlive &&
						this.teamInfo.members.some(
							(m) => m.steamId.equals(member.steamId) && m.isAlive,
						)
					) {
						this.handlePlayerDeath(member);
					}
				}
				this.notifyPresenceChanges(
					this.teamInfo.members,
					msg.response.teamInfo.members,
				);
				this.teamInfo = msg.response.teamInfo;
			}
		});
	}

	// !teamtimes: online/offline + AFK lines for TEAM CHAT (unlike the Discord
	// presence notices below — different audience, so deliberately separate).
	// The state machine always runs on the poll; `enabled` gates the output.
	trackTeamTimes(members) {
		const { events, nextState } = stepTeamTimes(
			this.teamTimesState,
			members,
			Date.now(),
			this.teamTimesEnabled,
		);
		this.teamTimesState = nextState;
		for (const ev of events) {
			const line = renderTeamTimesEvent(ev);
			if (line) this.sendTeamMessage(line);
		}
	}

	// Per-member last-online stamps (web team panel). Runs on every team poll;
	// a write happens only when a stamp actually froze (someone went offline /
	// left the team) plus a 30-min heartbeat while anyone is on — same policy
	// and reasoning as persistLastTeamOnline below.
	maintainTeamLastOnline(members) {
		const now = Date.now();
		const { map, onlineIds, wentOffline } = stepTeamLastOnline(
			this.teamLastOnline,
			this.teamOnlineIds,
			members,
			now,
		);
		this.teamLastOnline = map;
		this.teamOnlineIds = onlineIds;
		const heartbeatDue =
			onlineIds.size > 0 &&
			now - this.teamLastOnlinePersistedAt >=
				RustPlusBot.PERSIST_TEAM_ONLINE_EVERY_MS;
		if (wentOffline || heartbeatDue) {
			this.teamLastOnlinePersistedAt = now;
			this.botManager.saveTeamLastOnline(
				this.botId,
				serializeTeamLastOnline(map),
			);
		}
	}

	toggleTeamTimes() {
		this.teamTimesEnabled = !this.teamTimesEnabled;
		// Persist best-effort (tryBool contract): a down backend keeps the flip
		// in-memory for this instance; the doc re-asserts itself on the next
		// /bots/start push either way.
		this.botManager.setTeamTimes(this.botId, this.teamTimesEnabled);
		this.sendTeamMessage(
			this.teamTimesEnabled
				? "Team times ON: announcing teammate online/offline and AFK (5min+ without moving). !teamtimes again to turn off."
				: "Team times OFF.",
		);
	}

	// --- Hibernation (the decision lives in rustplus/hibernation.js) ---

	get hibernating() {
		return !!(this.hibernation && this.hibernation.hibernating);
	}

	// Backend writes for the last-online stamp are throttled: a heartbeat at
	// most every 30 min while someone is online, plus one write the moment the
	// LAST teammate leaves — that freeze timestamp is exactly what a restart
	// needs to resume the 24h clock. (Writing on every 1.5s poll would be a
	// Mongo write per bot per poll for a value nobody reads until a restart.)
	static PERSIST_TEAM_ONLINE_EVERY_MS = 30 * 60 * 1000;

	stepHibernationState(anyOnline) {
		const prev = this.hibernation;
		const { next, event } = stepHibernation(prev, anyOnline, Date.now());
		this.hibernation = next;

		if (event === "sleep") this.enterHibernation();
		if (event === "wake") this.exitHibernation();

		// First-ever observation on a doc without a stamp starts the clock —
		// persist it once so a restart continues that clock instead of resetting.
		const clockStarted =
			prev.lastTeamOnlineAt == null && next.lastTeamOnlineAt != null;
		if (anyOnline) {
			if (
				Date.now() - this.lastTeamOnlinePersistedAt >=
				RustPlusBot.PERSIST_TEAM_ONLINE_EVERY_MS
			) {
				this.persistLastTeamOnline(next.lastTeamOnlineAt);
			}
		} else if (this.prevAnyTeamOnline === true || clockStarted) {
			this.persistLastTeamOnline(next.lastTeamOnlineAt);
		}
		this.prevAnyTeamOnline = anyOnline;
	}

	persistLastTeamOnline(atMs) {
		this.lastTeamOnlinePersistedAt = Date.now();
		this.botManager.setLastTeamOnline(this.botId, atMs);
	}

	// 24h without a single teammate online: this server is (for now) dead to
	// the team — stop spending API budget on it. Releasing the shared feed
	// stops the 1.5s getMapMarkers poll IF this bot was its last subscriber;
	// another user's bot on the same game server keeps the feed alive for
	// themselves, untouched. The BattleMetrics roster poll pauses via
	// PlayerTracker's hibernating gate, so the bm-gateway simply stops being
	// asked about this server (cache expires, zero upstream calls remain).
	// Interactive commands (!track, !wipe, Discord-issued lookups) still work —
	// only background polling sleeps.
	enterHibernation() {
		if (this.feed) {
			this.botManager.releaseMarkerFeed(this);
			this.feed = null;
		}
		this.log.info(
			"hibernating: 24h without a teammate online - marker poll released, BM tracking paused, team poll 1/min",
		);
		this.hibernationAnnounced = true;
		this.sendTeamMessage(
			"No teammate online for 24h - Rustbot is hibernating. Scans pause until a teammate comes back.",
		);
	}

	// A teammate is back: rebuild what sleep released. getMarkerFeed hands back
	// the live shared feed if another bot kept it running (we just re-join), or
	// a fresh one whose silent seed pass swallows the hibernation gap's marker
	// churn instead of replaying it as announcements. The wake stays silent when
	// the sleep was silent too (a boot straight into hibernation) — announcing
	// a hibernation the team never heard about would only confuse.
	exitHibernation() {
		if (!this.feed && this.botManager && this.botManager.getMarkerFeed) {
			this.feed = this.botManager.getMarkerFeed(`${this.server}:${this.port}`);
		}
		if (this.feed) this.feed.subscribe(this);
		if (this.playerTracker) this.playerTracker.resumeFromHibernation();
		this.log.info("woke from hibernation - a teammate is online again");
		if (this.hibernationAnnounced) {
			this.sendTeamMessage(
				"Rustbot is awake - a teammate is back online, scans resumed.",
			);
		}
		this.hibernationAnnounced = false;
	}

	// Teammate server join/leave -> the bound Discord channel ONLY (in-game the
	// team sees connections themselves; the value is for whoever's away) — but
	// ALWAYS into the admin chat log, binding or not.
	notifyPresenceChanges(prevMembers, currMembers) {
		const { joined, left } = diffTeamPresence(prevMembers, currMembers);
		const post = (line) => {
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: line,
			});
			if (this.discordChannel) {
				this.botManager.sendMessageToBoundChannels(this.discordChannel, line);
			}
		};
		for (const name of joined) post(`🟢 ${name} is online`);
		for (const name of left) post(`🔴 ${name} went offline`);
	}

	// Vending lookups read the shared feed's latest snapshot (≤1.5s old) instead
	// of issuing their own getMapMarkers; direct call only as a cold-start
	// fallback before the feed's first pass.
	withMarkers(fn) {
		const snapshot = this.feed && this.feed.latestMarkers;
		if (snapshot) {
			fn(snapshot);
			return;
		}
		this.rustplus.getMapMarkers((message) => {
			const markers =
				(message.response.mapMarkers && message.response.mapMarkers.markers) || [];
			fn(markers);
		});
	}

	calculatePrices(args) {
		const parts = args.split(/\s+/);
		if (parts.length == 1) {
			//TODO: General search for items in shop without payment item
			this.sendTeamMessage('Wrong syntax! Try: !price "payment" "item"');
			return;
		}

		const payment = parts[0];
		const paymentId = this.getPaymentId(payment);
		var itemId, itemName;

		if (!paymentId) {
			//CASE FOR DIREKT ITEM LOOKUP
			itemName = parts.join(" ");
			itemId = this.getItemIdbyName(itemName);
		} else {
			//ITEM LOOKUP WITH PAYMENT METHOD
			itemName = parts.slice(1).join(" ");
			itemId = this.getItemIdbyName(itemName);
		}

		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !price "payment" "item"');
			return;
		}

		this.withMarkers((allMapMarkers) => {
			if (paymentId) {
				this.specificItemLookup(
					itemId,
					paymentId,
					allMapMarkers,
					payment,
					itemName,
				);
			} else {
				this.direktItemLookup(itemId, allMapMarkers, itemName);
			}
		});
	}

	// Order SELECTION lives in rustplus/shopLookup.js (pure, snapshot-tested);
	// these methods only render the picks into chat lines.
	specificItemLookup(itemId, paymentId, markers, payment, itemName) {
		const picks = specificOrders(markers, itemId, paymentId);

		if (picks.length === 0) {
			this.sendTeamMessage(
				"No shop is selling " + itemName + " for " + payment + ".",
			);
			return;
		}

		for (const { order, marker } of picks) {
			this.sendTeamMessage(
				itemName +
					" selling for " +
					order.costPerItem +
					" " +
					payment +
					" in " +
					this.mapCoords(marker),
			);
		}
	}

	direktItemLookup(itemId, markers, itemName) {
		const picks = direktOrders(markers, itemId);

		if (picks.length === 0) {
			this.sendTeamMessage("No shop is selling " + itemName + ".");
			return;
		}

		for (const { marker } of picks) {
			this.sendTeamMessage(
				itemName + " selling in " + this.mapCoords(marker),
			);
		}
	}

	// !find "<item>" — list up to 5 distinct buying options for an item: the price
	// and which currency (material) it's sold for, plus where. Unlike !price it
	// doesn't need a payment item, and unlike the direkt lookup it shows the cost.
	findItem(args) {
		const itemName = args.trim();
		if (!itemName) {
			this.sendTeamMessage('Wrong syntax! Try: !find "item"');
			return;
		}

		const itemId = this.getItemIdbyName(itemName);
		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !find "item"');
			return;
		}

		this.withMarkers((markers) => {
			// Up to 5 genuinely different buying options (deduped by price+currency,
			// cheapest first) — selection logic in shopLookup.js.
			const picks = findOptions(markers, itemId);

			if (picks.length === 0) {
				this.sendTeamMessage("No shop is selling " + itemName + ".");
				return;
			}

			for (const { order, marker } of picks) {
				this.sendTeamMessage(
					itemName +
						": " +
						order.costPerItem +
						" " +
						this.getItemNameById(order.currencyId) +
						" in " +
						this.mapCoords(marker),
				);
			}
		});
	}

	// !compete <item> — the SELLING side of !find: the price to beat in each
	// main currency (cheapest listing, and which grid it's in). What to actually
	// list at is the seller's call. Reads the same shared marker snapshot, so it
	// costs no extra Rust+ call. Market logic is pure — see competeLookup.js.
	competePrices(args) {
		const itemName = stripQuotes((args || "").trim());
		if (!itemName) {
			this.sendTeamMessage("Wrong syntax! Try: !compete mp5a4");
			return;
		}
		const itemId = this.getItemIdbyName(itemName);
		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !compete "item"');
			return;
		}
		// The matcher is fuzzy ("mp5" -> MP5A4), so answer under the name the
		// market actually uses, not the abbreviation that was typed.
		const label = this.getItemNameById(itemId);
		this.withMarkers((markers) => {
			const market = competeMarket(
				markers,
				itemId,
				mainCurrencies(this.paymentItems),
			);
			for (const line of competeLines(label, market, (m) => this.mapCoords(m))) {
				this.sendTeamMessage(line);
			}
		});
	}

	// !translate <lang> <text> — translate `text` to `lang` via DeepL (source is
	// auto-detected) and reply on both surfaces. Rust chat is ASCII-only
	// (chatSanitizer.js): a target written in a non-Latin script would fold to a
	// wall of "?" in-game, so those go to the bound Discord channel only, with a
	// short heads-up left in-game instead of garbage.
	translateMessage(args, sender) {
		const usage = "Wrong syntax! Try: !translate <lang> <text>, e.g. !translate es hey guys";
		const raw = (args || "").trim();
		const spaceIdx = raw.indexOf(" ");
		if (!raw || spaceIdx === -1) {
			this.sendTeamMessage(usage);
			return;
		}
		const target = normalizeTargetLang(raw.slice(0, spaceIdx));
		const text = raw.slice(spaceIdx + 1).trim();
		if (!target || !text) {
			this.sendTeamMessage(usage);
			return;
		}
		// DeepL bills by the CHARACTER against one key shared by every tenant, so
		// the length of a single call is as much a budget as the number of them.
		// In-game chat truncates near 128 anyway; this is the Discord path's cap.
		if (text.length > RustPlusBot.MAX_TRANSLATE_CHARS) {
			this.sendTeamMessage(
				`That's too long to translate (max ${RustPlusBot.MAX_TRANSLATE_CHARS} characters).`,
			);
			return;
		}
		if (!this.translateClient) {
			this.sendTeamMessage("Translation isn't set up on this bot.");
			return;
		}
		this.translateClient.translate(text, target).then((result) => {
			if (!result.ok) {
				this.log.info(`!translate failed (${target}): ${result.message}`);
				this.sendTeamMessage(
					result.quotaExceeded
						? "Translation quota is used up for now."
						: "Translation failed, try again.",
				);
				return;
			}
			const discordText = `${sender} -> ${target}: ${result.text}`;
			if (isAsciiSafeLang(target)) {
				this.replyDual(`[${target}] ${result.text}`, discordText);
			} else {
				this.replyDual(
					`[${target}] posted to Discord - script doesn't render in-game.`,
					discordText,
				);
			}
		});
	}

	// Reload the persisted !watch list from the backend (same backend-token-race
	// retry idiom as PlayerTracker.load — a container start pushes this bot
	// before our backend login landed, so `undefined` means retry, never "empty").
	// Merge-only: anything the team watched while the backend was unreachable
	// wins over the stored snapshot.
	loadWatchedItems(attempt = 0) {
		if (this.stopped || this.watchLoaded) return;
		this.botManager.getWatchedItems(this.botId).then((stored) => {
			if (this.stopped || this.watchLoaded) return;
			if (stored === undefined) {
				const delay = attempt < 5 ? 20000 : 5 * 60 * 1000;
				this.watchReloadTimer = setTimeout(
					() => this.loadWatchedItems(attempt + 1),
					delay,
				);
				return;
			}
			this.watchLoaded = true;
			let restored = 0;
			for (const [id, name] of Object.entries(stored || {})) {
				// JSON object keys are strings; the in-memory map is keyed by the
				// numeric item id diffWatchedListings compares against.
				const itemId = Number(id);
				if (!Number.isFinite(itemId) || this.watchedItems.has(itemId)) continue;
				this.watchedItems.set(itemId, name);
				restored++;
			}
			if (restored > 0) {
				// Seed current listings as already-seen — a reload must alert on
				// FUTURE listings, not re-announce everything on the map.
				this.withMarkers((markers) => {
					const { nextSeen } = diffWatchedListings(
						markers,
						new Set(this.watchedItems.keys()),
						this.watchSeen,
					);
					this.watchSeen = nextSeen;
				});
				this.log.info(`restored ${restored} watched item(s) from backend`);
			}
		});
	}

	// Full-set replace on the bot doc, fire-and-forget (trackedPlayers contract).
	persistWatchedItems() {
		const stored = {};
		for (const [id, name] of this.watchedItems) stored[String(id)] = name;
		this.botManager.saveWatchedItems(this.botId, stored);
	}

	// !watch "<item>" — alert team chat when the item gets newly listed / restocked in
	// any vending machine. Seeds current listings as already-seen so only future ones
	// alert. !unwatch / !watchlist manage it.
	watchItem(args) {
		const itemName = args.trim();
		if (!itemName) {
			this.sendTeamMessage('Wrong syntax! Try: !watch "item"');
			return;
		}
		const itemId = this.getItemIdbyName(itemName);
		if (!itemId) {
			this.sendTeamMessage('No item found! Try: !watch "item"');
			return;
		}
		if (this.watchedItems.has(itemId)) {
			this.sendTeamMessage("Already watching " + itemName + ".");
			return;
		}
		this.watchedItems.set(itemId, itemName);
		this.persistWatchedItems();
		// Seed current listings so we only alert on new/restocked ones from here.
		this.withMarkers((markers) => {
			const { nextSeen } = diffWatchedListings(markers, new Set([itemId]), new Set());
			for (const key of nextSeen) this.watchSeen.add(key);
			this.sendTeamMessage(
				'Watching "' + itemName + '" — will alert on new listings.',
			);
		});
	}

	unwatchItem(args) {
		const q = (args || "").trim().toLowerCase();
		if (!q) {
			this.sendTeamMessage('Usage: !unwatch "item"');
			return;
		}
		for (const [id, name] of this.watchedItems) {
			if (name.toLowerCase() === q || name.toLowerCase().includes(q)) {
				this.watchedItems.delete(id);
				this.persistWatchedItems();
				this.sendTeamMessage("Stopped watching " + name + ".");
				return;
			}
		}
		this.sendTeamMessage('Not watching "' + args + '".');
	}

	listWatched() {
		if (this.watchedItems.size === 0) {
			this.sendTeamMessage("Not watching any items.");
			return;
		}
		this.sendTeamMessage("Watching: " + [...this.watchedItems.values()].join(", "));
	}

	// Per-tick hook (from the shared MarkerFeed): announce newly-listed/restocked watched items.
	checkWatchedItems(markers) {
		if (this.watchedItems.size === 0) return;
		const { newListings, nextSeen } = diffWatchedListings(
			markers,
			new Set(this.watchedItems.keys()),
			this.watchSeen,
		);
		this.watchSeen = nextSeen;
		for (const { order, marker } of newListings) {
			const name = this.watchedItems.get(order.itemId);
			this.sendTeamMessage(
				"Watch: " +
					name +
					" listed for " +
					order.costPerItem +
					" " +
					this.getItemNameById(order.currencyId) +
					" in " +
					this.mapCoords(marker),
			);
		}
	}

	// --- Device maintenance: wipe purge, destroyed-device removal, upkeep ---
	// Upkeep below this many seconds triggers a team-chat alert from the poll.
	// 1h, deliberately tight: below-24h is the NORMAL state of most TCs, so the
	// old 24h warning re-fired after every restart/redeploy and read as spam.
	// Below-1h is an actual emergency, and the poll (10 min) still catches the
	// 60->0 window comfortably.
	static UPKEEP_THRESHOLD_SECS = 60 * 60; // 1h
	static DEVICE_MAINTENANCE_MS = 10 * 60 * 1000; // 10 min
	static ENTITY_INFO_TIMEOUT_MS = 8000;

	// Promisified getEntityInfo (rpRequest handles the timeout so an unreachable
	// entity can't hang a scan). Resolves { payload, notFound }: notFound is the
	// server explicitly answering "not_found" — the entity was destroyed or picked
	// up. An UNPOWERED device still exists and answers with a payload, so it is
	// NOT notFound; and timeouts/other errors leave notFound false so lag can
	// never delete anything.
	async entityInfoOnce(id) {
		const message = await this.rpRequest((cb) =>
			this.rustplus.getEntityInfo(id, cb),
		);
		const response = (message && message.response) || {};
		const payload = response.entityInfo && response.entityInfo.payload;
		return {
			payload: payload || null,
			// AppEntityType: 1 Switch, 2 Alarm, 3 StorageMonitor (dashboard panels
			// split switch rows from TC-monitor rows by this).
			type: (response.entityInfo && response.entityInfo.type) || null,
			notFound: !!(response.error && response.error.error === "not_found"),
		};
	}

	// One pass over every stored device: read each entity once and share the result
	// between destroyed-device cleanup and the upkeep alerts (upkeep used to run its
	// own full scan). Returns [{ id, name, payload, notFound }], or null when the
	// device list couldn't be read (backend down — do nothing rather than guess).
	async scanDevices() {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			return null;
		}
		if (!devices) return null;
		return Promise.all(
			Object.keys(devices).map(async (id) => {
				const { payload, type, notFound } = await this.entityInfoOnce(id);
				return { id, name: devices[id], payload, type, notFound };
			}),
		);
	}

	// One device scan, shared by everyone who wants one.
	//
	// scanDevices() costs one getEntityInfo per paired device, fired concurrently.
	// That spends a bucket the GAME SERVER enforces — 25 tokens refilling at 3/s
	// per player, and exceeding it drops requests and closes the companion socket,
	// with hot reconnect loops reported to extend the throttle for tens of minutes
	// (see apiLedger.js). The dashboard path was guarded; the chat path was not, so
	// five !upkeep lines on a bot with ten devices was 50 requests in five seconds
	// and the bot went dark.
	//
	// A result younger than maxAgeMs is reused, and callers that arrive while a
	// scan is in flight await THAT scan rather than starting their own.
	// The window is on the CLOCK, not on the result: a failed scan stamps it too,
	// so a bot whose backend is down does not re-dial on every chat line. Callers
	// already treat a null as "say nothing rather than guess".
	async sharedDeviceScan(maxAgeMs = RustPlusBot.DASHBOARD_DEVICES_MS, now = Date.now()) {
		if (now - this.deviceStatesFetchedAt <= maxAgeMs) {
			return this.deviceStates;
		}
		if (this.deviceScanPromise) return this.deviceScanPromise;

		this.deviceScanInflight = true;
		this.deviceScanPromise = this.scanDevices()
			.then((scans) => {
				if (scans) this.deviceStates = scans;
				return scans;
			})
			.catch(() => null)
			.finally(() => {
				this.deviceScanInflight = false;
				this.deviceScanPromise = null;
				// Stamped even on failure: a bot whose backend is down must not
				// retry the scan on every chat line.
				this.deviceStatesFetchedAt = Date.now();
			});
		return this.deviceScanPromise;
	}

	// Read every paired device and keep the ones that are Tool Cupboards (storage
	// monitors with upkeep). Returns [{ id, name, payload }].
	async collectToolCupboards() {
		const scans = await this.sharedDeviceScan();
		if (!scans) return [];
		return scans.filter((m) => isToolCupboard(m.payload));
	}

	// !upkeep — compact hours-only overview of every paired TC on one line:
	// "main - 3hr10min, outer1 - 10hr05min". The detail (exact time + material
	// stock) moved to !upkeep <name>, same format as the LOW UPKEEP alert.
	async upkeepInfo(args) {
		const name = stripQuotes((args || "").trim());
		if (name) return this.upkeepDetail(name);

		const tcs = await this.collectToolCupboards();
		if (tcs.length === 0) {
			this.sendTeamMessage(
				"No Tool Cupboard monitor paired. Pair a storage monitor on your TC, then !add tc.",
			);
			return;
		}
		for (const line of upkeepSummaryLines(tcs)) {
			this.sendTeamMessage(line);
		}
	}

	// !upkeep <name> — one TC in full: precise time left + upkeep-material stock.
	async upkeepDetail(name) {
		let devices;
		try {
			devices = await this.botManager.getDevices(this.botId);
		} catch (err) {
			devices = null;
		}
		const found = findDeviceByName(devices, name);
		if (!found) {
			this.sendTeamMessage(
				'No device named "' + name + '". !devices lists what\'s saved.',
			);
			return;
		}
		const { payload, notFound } = await this.entityInfoOnce(found.id);
		if (notFound) {
			this.sendTeamMessage(
				'"' + found.name + '" no longer exists in game (destroyed or picked up).',
			);
			return;
		}
		if (!payload) {
			this.sendTeamMessage('"' + found.name + "\" didn't answer - try again.");
			return;
		}
		if (!isToolCupboard(payload)) {
			this.sendTeamMessage(
				'"' + found.name + '" is not a TC monitor - it reports no upkeep.',
			);
			return;
		}
		this.sendTeamMessage(
			found.name + " - " + upkeepMessage(payload, (iid) => this.getItemNameById(iid)),
		);
	}

	// --- Live-dashboard lazy refresh + web actions ---
	static DASHBOARD_TIME_MS = 60 * 1000; // getTime while watched: 1 token/min
	// Longest text one !translate may bill to the shared DeepL key.
	static MAX_TRANSLATE_CHARS = 200;

	static DASHBOARD_DEVICES_MS = 60 * 1000; // device scan while watched: N tokens/min
	static DASHBOARD_GROUPS_MS = 10 * 1000; // groups re-read: backend only, 0 Rust+ cost
	// getInfo while watched: 2 tokens/min. Faster than the others because this
	// is the population counter in the page header — a minute-old pop on a 350-
	// slot server reads as broken.
	static DASHBOARD_INFO_MS = 30 * 1000;

	// Fire-and-forget: called from every getDashboardSnapshot read. The read
	// itself stays synchronous and zero-cost — fresh data lands in the caches
	// for a LATER push (at the 2s push cadence the lag is invisible). Stamps
	// fetchedAt even on failure so a broken call can't turn into a hammer.
	maybeRefreshDashboardState() {
		if (
			this.stopped ||
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		) {
			return;
		}
		const now = Date.now();
		if (
			!this.gameTimeInflight &&
			now - this.gameTimeFetchedAt > RustPlusBot.DASHBOARD_TIME_MS
		) {
			this.gameTimeInflight = true;
			this.rpRequest((cb) => this.rustplus.getTime(cb)).then((msg) => {
				this.gameTimeInflight = false;
				this.gameTimeFetchedAt = Date.now();
				const t = msg && msg.response && msg.response.time;
				if (t) this.gameTime = this.noteGameTime(t);
			});
		}
		// Live pop/queue for the header. Replaces serverInfo wholesale, which also
		// keeps mapSize/seed/wipeTime current for grid math and the client's
		// mapVersion — the wipe BASELINE is the persisted one (see checkWipe), so
		// refreshing this can't disturb wipe detection. A partial/failed answer is
		// dropped rather than clobbering a good one.
		if (
			!this.serverInfoInflight &&
			now - this.serverInfoFetchedAt > RustPlusBot.DASHBOARD_INFO_MS
		) {
			this.serverInfoInflight = true;
			this.rpRequest((cb) => this.rustplus.getInfo(cb)).then((msg) => {
				this.serverInfoInflight = false;
				this.serverInfoFetchedAt = Date.now();
				const info = msg && msg.response && msg.response.info;
				if (info && info.mapSize) this.serverInfo = info;
			});
		}
		this.maybeRefreshDeviceState(now);
	}

	// The device half of the lazy dashboard refresh, callable on its own: the
	// admin panel's devices read (BotManager.getDevicesSnapshot) kicks THIS
	// rather than the whole dashboard set, so watching a bot's admin page costs
	// the device scan but not the getTime/getInfo cadence a live-map viewer pays.
	maybeRefreshDeviceState(now = Date.now()) {
		// A latched bot is refused every request by the game server, so polling on
		// a viewer's behalf spends tokens that can only come back as errors — and
		// keeps the socket busy enough to look alive. The half-hour re-probe is
		// the only thing allowed to talk to a broken pairing.
		if (this.pairingBroken) return;
		if (
			this.stopped ||
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		) {
			return;
		}
		// Same shared scan the chat commands take, so a viewer opening the panel
		// while someone types !upkeep costs one scan between them, not two.
		this.sharedDeviceScan(RustPlusBot.DASHBOARD_DEVICES_MS, now);
		// Groups used to ride the device-scan interval, which meant a !gadd could
		// sit invisible for a minute AND was skipped entirely whenever the scan
		// was in flight or not yet due. This is a BACKEND read, not a Rust+ call —
		// it costs nothing against the game's token bucket — so it gets its own,
		// much shorter clock. Mutations write straight through (see
		// noteDeviceGroupsChanged); this loop is the safety net that catches
		// changes made outside this instance, e.g. the backend pruning group
		// membership when a device is removed.
		if (
			!this.deviceGroupsInflight &&
			now - this.deviceGroupsFetchedAt > RustPlusBot.DASHBOARD_GROUPS_MS
		) {
			this.deviceGroupsInflight = true;
			this.fetchDeviceGroups().then((groups) => {
				this.deviceGroupsInflight = false;
				this.deviceGroupsFetchedAt = Date.now();
				if (groups !== undefined) this.deviceGroupsCache = groups;
			});
		}
	}

	// Every getTime answer, wherever it came from, teaches the rate curve — the
	// clock's speed varies ~10x over a day and no AppTime field describes that
	// shape, so it has to be observed (see gameClock.js). Returns the cache
	// entry the dashboard ships: the raw payload plus the two answers the web
	// would otherwise have to recompute (and get wrong).
	noteGameTime(t) {
		if (!t) return this.gameTime;
		const fetchedAt = Date.now();
		this.clockCurve.note(t.time, fetchedAt);
		const next = nextSunEvent(t, this.clockCurve);
		return {
			time: t.time,
			sunrise: t.sunrise,
			sunset: t.sunset,
			dayLengthMinutes: t.dayLengthMinutes,
			// Server's manual time multiplier (1 on both prod servers) — NOT the
			// day/night curve, which is what minPerGameHour carries.
			timeScale: t.timeScale,
			minPerGameHour: currentRate(t, this.clockCurve),
			nextEvent: {
				kind: next.kind,
				at: next.at,
				minutes: next.realMinutes,
				learned: next.learned,
			},
			fetchedAt,
		};
	}

	// --- Dashboard cache invalidation ---
	// Anything that changes the device registry or the groups map has to reach
	// the web panel on the NEXT 2s push, not whenever the lazy interval next
	// comes round — a !gadd that takes a minute (or a page reload) to show up
	// reads as broken. Groups arrive with the new map already in hand, so they
	// are written through and the fetch clock reset; device rows need a real
	// entity scan, so they can only be marked stale.

	// Registry changed (!add / !remove / destroyed device / wipe purge): the next
	// snapshot read rescans instead of waiting out DASHBOARD_DEVICES_MS.
	noteDevicesChanged() {
		this.deviceStatesFetchedAt = 0;
	}

	// Groups changed. Pass the new map to publish it immediately; pass nothing
	// when the change happened backend-side (device removal prunes membership)
	// and only the re-read is due.
	noteDeviceGroupsChanged(groups) {
		if (groups) this.deviceGroupsCache = groups;
		this.deviceGroupsFetchedAt = 0;
	}

	// One switch's live value changed (chat !toggle / !toggleh). Patching the
	// cached payload keeps the web row in step without spending a scan — same
	// trick setDeviceValueFromWeb uses for the web's own flips.
	noteDeviceValue(deviceId, value) {
		if (!this.deviceStates) return;
		const dev = this.deviceStates.find((d) => String(d.id) === String(deviceId));
		if (dev && dev.payload) dev.payload.value = !!value;
	}

	// Web dashboard group toggle — silent, same contract as the switch one
	// above. The group owns the state: it's persisted FIRST (so the flip sticks
	// even when a member is unpowered/unreachable) and every member is then SET
	// to it, never flipped individually — that's what makes a mixed group
	// converge, exactly like !t does in game.
	async setGroupValueFromWeb(groupName, value) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return false;
		}
		const groups = await this.fetchDeviceGroups();
		if (groups === undefined) return false;
		const verdict = classifyGroupSet(groups, groupName, value);
		if (verdict.kind !== "ok") return false;
		const saved = await this.botManager.setDeviceGroups(this.botId, verdict.groups);
		if (!saved) return false;
		this.noteDeviceGroupsChanged(verdict.groups); // next push confirms, no refetch
		await Promise.all(
			verdict.members.map((id) =>
				this.rpRequest((cb) =>
					this.rustplus.setEntityValue(id, verdict.newState, cb),
				),
			),
		);
		// Member switches now read the new state; keep the switch rows in step
		// instead of showing stale values until the next 60s scan.
		for (const id of verdict.members) this.noteDeviceValue(id, verdict.newState);
		return true;
	}

	// Web dashboard switch toggle — silent (no team-chat line, unlike !toggle).
	// The cache is updated on success so the next 2s push confirms the flip
	// without waiting out the 60s scan interval.
	async setDeviceValueFromWeb(deviceId, value) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return false;
		}
		const resp = await this.rpRequest((cb) =>
			this.rustplus.setEntityValue(deviceId, !!value, cb),
		);
		const err = resp && resp.response && resp.response.error;
		const ok = !!resp && !err;
		if (ok) this.noteDeviceValue(deviceId, value);
		return ok;
	}

	startDeviceMaintenance() {
		if (this.maintenanceInterval) clearInterval(this.maintenanceInterval);
		this.maintenanceInterval = this.guardedInterval(
			"device maintenance",
			() => this.deviceMaintenance(),
			RustPlusBot.DEVICE_MAINTENANCE_MS,
		);
	}

	// The 10-min device pass: wipe check first (a wipe empties the whole list, so
	// per-device removals would only spam), then drop devices the server says no
	// longer exist, then upkeep alerts from the same scan.
	async deviceMaintenance() {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return;
		}
		try {
			if (await this.checkWipe()) return;
			const scans = await this.sharedDeviceScan();
			if (!scans) return;
			await this.removeDestroyedDevices(scans);
			this.applyUpkeepAlerts(scans.filter((s) => !s.notFound));
		} catch (err) {
			this.log.error("device maintenance failed:", err.message);
		}
	}

	// A destroyed/picked-up smart device never comes back under the same id (the
	// replacement pairs with a NEW id), so a "not_found" answer means the stored
	// entry is dead weight: drop it and tell the team. Unpowered-but-standing
	// devices still answer getEntityInfo and are kept.
	async removeDestroyedDevices(scans) {
		for (const scan of scans) {
			if (!scan.notFound) continue;
			const removed = await this.botManager.removeDevice(this.botId, scan.id);
			if (!removed) continue; // backend blip — keep it, retry next pass
			this.upkeepAlerted.delete(String(scan.id));
			this.noteDevicesChanged();
			this.noteDeviceGroupsChanged(); // backend pruned it out of its group
			this.sendTeamMessage(
				'Removed "' +
					scan.name +
					'" (id ' +
					scan.id +
					") - it no longer exists in game (destroyed or picked up).",
			);
		}
	}

	// Upkeep alerts from an existing scan (diffUpkeepAlerts ignores non-TC
	// payloads). Two tiers: crossing below 1h warns once, actually running OUT
	// escalates once more — the base is decaying at that point. Each tier fires
	// once and only re-arms after a refill above the threshold (no respam).
	applyUpkeepAlerts(monitors) {
		if (!monitors || monitors.length === 0) return;
		const { alerts, nextAlerted } = diffUpkeepAlerts(
			monitors,
			RustPlusBot.UPKEEP_THRESHOLD_SECS,
			this.upkeepAlerted,
			(iid) => this.getItemNameById(iid),
		);
		this.upkeepAlerted = nextAlerted;
		for (const a of alerts) {
			if (a.tier !== "expired") {
				this.sendTeamMessage("LOW UPKEEP " + a.name + " - " + a.message);
				continue;
			}
			// Name what ran out — "refill the TC" doesn't say WHICH pile to haul.
			const missing = missingUpkeepText(a.payload, (iid) =>
				this.getItemNameById(iid),
			);
			this.sendTeamMessage(
				"UPKEEP EXPIRED " +
					a.name +
					" - base is decaying" +
					(missing ? ", " + missing : "") +
					"!",
			);
		}
	}

	// --- Wipe detection + purge (see rustplus/wipeDetect.js for the reasoning) ---
	// Compare the server's wipe fingerprint (wipeTime/seed/mapSize) against the
	// persisted baseline; on change every stored entity id is dead (and may even be
	// re-issued to someone else's entity on the fresh map), so purge them all at
	// once and announce it. Returns true when a wipe was detected AND handled.
	async checkWipe() {
		if (this.wipeCheckInFlight) return false;
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			return false;
		}
		this.wipeCheckInFlight = true;
		try {
			const infoMsg = await this.rpRequest((cb) => this.rustplus.getInfo(cb));
			const info = infoMsg && infoMsg.response && infoMsg.response.info;
			const current = wipeStateFromInfo(info);
			if (!current) return false;

			const stored = await this.botManager.getWipeState(this.botId);
			if (!stored) return false; // backend unreachable — never purge blind

			if (!isCompleteWipeState(stored)) {
				// First sight of this server: adopt the fingerprint silently.
				this.botManager.setWipeState(this.botId, current);
				return false;
			}
			if (!hasWipeHappened(stored, current)) return false;

			// Wipe! Purge first, then persist the new baseline, then announce —
			// if anything fails we bail WITHOUT advancing the baseline so the next
			// pass retries instead of leaving stale devices behind forever.
			let count = 0;
			try {
				const devices = await this.botManager.getDevices(this.botId);
				count = devices ? Object.keys(devices).length : 0;
			} catch (err) {
				/* count is cosmetic */
			}
			const cleared = await this.botManager.clearDevices(this.botId);
			if (!cleared) return false;
			const persisted = await this.botManager.setWipeState(this.botId, current);
			if (!persisted) return false;

			// Per-wipe scratch state: alerted TCs and seen vending listings are keyed
			// by dead ids now.
			this.upkeepAlerted = new Set();
			this.watchSeen = new Set();
			this.lastPairedId = null;
			this.lastPairedAt = 0;
			// clearDevices() emptied both the registry and every group — the web
			// panel must empty with it, not keep drawing dead switches.
			this.deviceStates = [];
			this.noteDevicesChanged();
			this.noteDeviceGroupsChanged({});
			// The map itself is new: fresh mapSize/seed for grid math right away.
			if (info) this.serverInfo = info;
			// Shared per-server event history (heli/cargo/oil timestamps, marker ids,
			// monuments) is pre-wipe garbage — reset so !heli answers "hasnt been seen
			// yet" instead of reporting a heli from the old map. Idempotent across the
			// server's bots.
			if (this.feed && this.feed.resetForWipe) this.feed.resetForWipe();
			// Tracked players reset each wipe too — who's worth tracking changes
			// with the map.
			let trackedCleared = 0;
			if (this.playerTracker && this.playerTracker.clearAllForWipe) {
				trackedCleared = this.playerTracker.clearAllForWipe();
			}
			// Map groups too — their positions and grid names belong to the old map.
			let groupsCleared = 0;
			if (this.groupTracker && this.groupTracker.clearAllForWipe) {
				groupsCleared = this.groupTracker.clearAllForWipe();
			}

			const clearedBits = [];
			if (count > 0) clearedBits.push(count + " paired devices");
			if (trackedCleared > 0) clearedBits.push(trackedCleared + " tracked players");
			if (groupsCleared > 0) clearedBits.push(groupsCleared + " map groups");
			this.sendTeamMessage(
				clearedBits.length > 0
					? "Wipe detected! Cleared " +
							clearedBits.join(" and ") +
							". Pair your new devices and !add them."
					: "Wipe detected! Fresh map - pair your devices and !add them.",
			);
			return true;
		} catch (err) {
			this.log.error("wipe check failed:", err.message);
			return false;
		} finally {
			this.wipeCheckInFlight = false;
		}
	}

	// --- Pairing feedback (via FCMListener -> BotManager.handleEntityPairing) ---
	static ENTITY_TYPE_NAMES = {
		1: "Smart Switch",
		2: "Smart Alarm",
		3: "Storage Monitor",
	};
	// How long an id-less !add trusts the pending pairing. Matches the FCM
	// listener's replay window (stalePush.js) — one story: pair, then name it
	// within 10 minutes.
	static PAIRING_FRESH_MS = 10 * 60 * 1000;

	// Confirm EVERY smart-entity pairing in team chat — alarms and storage monitors
	// used to pair with no feedback at all. Switches/monitors need a team-chosen
	// name (!toggle/!upkeep address them by it), so they get an !add hint.
	// Smart Alarms are saved IMMEDIATELY under "alarm-<id>": their alerts carry the
	// title/message set in-game, so a bot-side name adds nothing — being registered
	// is what matters (wipe purge + destroyed-detection then cover them).
	// opts.stale = a replayed push from before a restart (only alarm pairings
	// arrive stale — the listener drops the rest): register if somehow missing,
	// but never chat about the expected case and never re-arm !add.
	async onEntityPaired(body, opts = {}) {
		const stale = !!(opts && opts.stale);
		const type = Number(body.entityType);
		const id = String(body.entityId);
		const typeName =
			RustPlusBot.ENTITY_TYPE_NAMES[type] || body.entityName || "Smart device";
		// Remembered for id-less !add — also for alarms: !add <name> right after
		// pairing one renames the auto-saved alarm-<id> entry. A stale replay
		// must NOT re-arm this: the pairing moment has long passed.
		if (!stale) {
			this.lastPairedId = id;
			this.lastPairedAt = Date.now();
		}

		if (type === 2) {
			let devices;
			try {
				devices = await this.botManager.getDevices(this.botId);
			} catch (err) {
				devices = null;
			}
			if (devices && devices[id] != null) {
				// Already registered — for a stale replay that's the expected
				// case, and total silence is the whole point of the stale flag.
				if (!stale) {
					this.sendTeamMessage(
						"Smart Alarm re-paired (id " +
							id +
							') - already saved as "' +
							devices[id] +
							'".',
					);
				}
				return;
			}
			const name = "alarm-" + id;
			// A user could in theory have hand-named another device "alarm-<this id>";
			// don't create an ambiguous name, fall back to the manual hint.
			const clash = findDeviceByName(devices, name);
			if (clash && clash.id !== id) {
				if (!stale) {
					this.sendTeamMessage(
						"Smart Alarm paired (id " + id + "). Save it: !add [name]",
					);
				}
				return;
			}
			const saved = await this.botManager.addDevice(this.botId, name, id);
			if (saved) this.noteDevicesChanged();
			if (stale && !saved) {
				// No chat for a failed recovery of an old replay — the next
				// replay or a fresh re-pair will retry.
				this.log.warn(
					`stale alarm pairing ${id} arrived unregistered but saving failed`,
				);
				return;
			}
			// A stale replay that actually SAVED something is the one replay
			// worth a line: the original push arrived while the bot was down,
			// and this registration is the recovery.
			this.sendTeamMessage(
				saved
					? "Smart Alarm paired and saved (id " +
							id +
							") - alerts use the title set in-game. !remove " +
							name +
							" to drop it."
					: "Smart Alarm paired (id " +
							id +
							") but saving failed - !add " +
							name +
							" " +
							id +
							" to retry.",
			);
			return;
		}

		// Belt and braces: the listener never forwards stale non-alarm pairings.
		if (stale) return;
		this.sendTeamMessage(
			typeName + " paired (id " + id + "). Save it: !add [name]",
		);
	}

	// --- Live Discord status panel ---
	static STATUS_PANEL_MS = 60 * 1000; // refresh cadence

	// Promisify a getX(callback) Rust+ call with a timeout so a hung request can't stall
	// the panel refresh. Resolves the raw message (or null).
	rpRequest(fn) {
		return new Promise((resolve) => {
			let done = false;
			const finish = (v) => {
				if (done) return;
				done = true;
				resolve(v);
			};
			const timer = setTimeout(() => finish(null), RustPlusBot.ENTITY_INFO_TIMEOUT_MS);
			try {
				fn((msg) => {
					clearTimeout(timer);
					finish(msg);
				});
			} catch (err) {
				clearTimeout(timer);
				finish(null);
			}
		});
	}

	startStatusPanel() {
		if (this.statusInterval) clearInterval(this.statusInterval);
		this.statusInterval = this.guardedInterval(
			"status panel refresh",
			() => this.refreshStatusPanel(),
			RustPlusBot.STATUS_PANEL_MS,
		);
		// First paint a few seconds after connect, once info/team calls can succeed.
		this.later(() => this.refreshStatusPanel(), 6000);
	}

	// Gather live server info and push the pinned status embed to the bound channel.
	async refreshStatusPanel() {
		if (!this.discordChannel) return; // only bound bots have a panel
		// isConnected() dereferences this.websocket, which disconnect() sets to null —
		// so the websocket check is not redundant with the rustplus one. Without it this
		// throws TypeError the moment it runs against a torn-down socket, which is
		// exactly what the 6s kick above did on a bot that got stopped in between.
		if (
			!this.rustplus ||
			!this.rustplus.websocket ||
			!this.rustplus.isConnected()
		)
			return;
		try {
			const [infoMsg, timeMsg, teamMsg] = await Promise.all([
				this.rpRequest((cb) => this.rustplus.getInfo(cb)),
				this.rpRequest((cb) => this.rustplus.getTime(cb)),
				this.rpRequest((cb) => this.rustplus.getTeamInfo(cb)),
			]);
			const info = (infoMsg && infoMsg.response && infoMsg.response.info) || {};
			const timeObj = timeMsg && timeMsg.response && timeMsg.response.time;
			// A bound bot refreshes this panel every 60s whether or not anyone is
			// watching the web — the cheapest source of clock samples there is.
			if (timeObj) this.gameTime = this.noteGameTime(timeObj);
			const team = teamMsg && teamMsg.response && teamMsg.response.teamInfo;
			const onlineNames = ((team && team.members) || [])
				.filter((m) => m.isOnline)
				.map((m) => m.name);

			const embed = buildStatusEmbed({
				serverName: info.name || this.serverName,
				players: info.players != null ? info.players : null,
				maxPlayers: info.maxPlayers != null ? info.maxPlayers : null,
				queued: info.queuedPlayers != null ? info.queuedPlayers : null,
				timeText: formatRustTime(timeObj && timeObj.time),
				onlineNames,
				events: {
					heli: {
						activeGrid:
							this.feed && this.feed.heliMarker
								? this.mapCoords(this.feed.heliMarker)
								: null,
						leftAt: (this.feed && this.feed.heliLeft) || null,
						spawnedAt: (this.feed && this.feed.lastHeli) || 0,
					},
					cargo: {
						activeGrid:
							this.feed && this.feed.cargoMarker
								? this.mapCoords(this.feed.cargoMarker)
								: null,
						leftAt: (this.feed && this.feed.cargoLeft) || null,
						spawnedAt: (this.feed && this.feed.lastCargo) || 0,
					},
					large: { calledAt: (this.feed && this.feed.lastLarge) || null },
					small: { calledAt: (this.feed && this.feed.lastSmall) || null },
				},
			});

			this.botManager.updateStatusPanel(this.discordChannel, embed);
		} catch (err) {
			this.log.error("status panel refresh failed:", err.message);
		}
	}

	// World coords -> "G12" grid ref (or off-map sector). Logic lives in
	// mapCoords.js (snapshot-tested).
	//
	// serverInfo comes from getInfo at connect and can legitimately be missing —
	// a rate-limited connect is the common case. Reading .mapSize off undefined
	// threw from inside a websocket callback, which killed the whole process, so
	// a plain `!heli` on a bot with no serverInfo dropped every tenant's bot.
	// Without a map size there is no honest grid ref, so say so.
	mapCoords(marker) {
		const mapSize = this.serverInfo && this.serverInfo.mapSize;
		if (!mapSize) return "unknown";
		return markerPosition(marker, mapSize);
	}
}

module.exports = RustPlusBot;
