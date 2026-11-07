// One bot = one Rust+ websocket to one game server.
//
// This file is the CONNECTION: dialling and redialling, proving the link is
// alive, the 1.5s team poll, deaths and presence, hibernation, wipe detection
// and the Discord status panel. It used to be 3,600 lines because every leaf
// command lived here too; those are now their own files and are mixed into the
// prototype at the bottom:
//
//   deviceCommands.js      !t / !add / !remove / !devices + device groups
//   deviceMaintenance.js   the 10-min device pass and !upkeep
//   dashboardState.js      the live dashboard's lazy caches + web actions
//   trackGroupCommands.js  !tgnew / !tgadd / !tgremove / !tgdelete / !tgroups
//   chatSend.js            every byte that leaves for team chat, and the echoes
//   pairingProbe.js        getInfo, and the "server refuses this pairing" latch
//   connectionRoute.js     relay vs direct route, may-we-dial, failure table,
//                          the one connection state (docs/rustplus-relay.md)
//
// They are mixins rather than helpers because each one reads and writes THIS
// bot's state and answers in ITS team chat, so `this` has to stay the bot.
const RustPlus = require("@liamcottle/rustplus.js");
const RustCommandHandler = require("./RustCommandHandler.js");
const PlayerTracker = require("../tracking/PlayerTracker.js");
const GroupTracker = require("../tracking/GroupTracker.js");
const { buildStatusEmbed, formatRustTime } = require("./statusPanel.js");
const { RateCurve } = require("./gameClock.js");
const {
	wipeStateFromInfo,
	isCompleteWipeState,
	hasWipeHappened,
} = require("./wipeDetect.js");
const { RecentMessages } = require("./recentMessages.js");
const { initPairing } = require("./pairingState.js");
const { formatDuration } = require("./reconnectPolicy.js");
const { serverKeyOf } = require("./relayRoute.js");
const { ApiLedger, classifyAppRequest } = require("./apiLedger.js");
const { markerPosition } = require("./mapCoords.js");
const { diffTeamPresence } = require("./teamPresence.js");
const { stepTeamTimes, renderTeamTimesEvent } = require("./teamTimes.js");
const {
	stepTeamLastOnline,
	serializeTeamLastOnline,
	deserializeTeamLastOnline,
} = require("./teamLastOnline.js");
const { initHibernation, stepHibernation } = require("./hibernation.js");
const { createTranslateClient } = require("./translateClient.js");
const { normalizeTargetLang, isAsciiSafeLang } = require("./translateLangs.js");
const { findDeviceByName } = require("./deviceAdd.js");
const { PAIRING_FRESH_MS } = require("./deviceCommands.js");
const { makeLog } = require("../util/log.js");
const { clearInterval } = require("timers");

// Loaded ONCE per process and shared by every bot.
//
// startUp() runs on every 'connected' event, so this was a readFileSync +
// JSON.parse of a ~340 KB table per bot per RECONNECT, each bot then keeping its
// own parsed copy — roughly 350 MB of heap at 1,000 bots, for identical data.
// Every use is a read (id -> display name), so one shared table is correct.
//
// require() also resolves relative to THIS file, where readFileSync("./…") was
// relative to the process working directory — it only worked because the
// container happens to start in node-bot/.
const tableLog = makeLog("bot");
let ALL_ITEMS = [];
try {
	ALL_ITEMS = require("../rustItems.json");
} catch (e) {
	tableLog.error("rustItems.json missing - item names will not resolve");
}

class RustPlusBot {
	// null until the first successful getInfo (pairingProbe) answers with the
	// server's name. Must stay falsy, not a placeholder string: this value is
	// rendered verbatim by the admin panel and persisted to the backend, and the
	// old literal "undefined" here survived truthiness checks all the way to the
	// screen whenever getInfo was slow or the pairing was latched.
	serverName = null;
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
	// Teammate-death polling.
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
	// --- route + connection state (connectionRoute.js, docs/rustplus-relay.md) ---
	// The relay id (GUID from the pairing push's `id`). Set = relay route;
	// unset = the legacy direct route through server/port.
	serverId = null;
	// The server's name as the backend stores it. Only a fallback for the
	// BattleMetrics lookup of a bot that never answered getInfo; serverName
	// below stays null until the game server itself names itself.
	storedName = null;
	// {state, route, since, detail, serverStatus} — the one connection state.
	conn = null;
	// The newest classified dial failure of the current outage, or null.
	lastFailure = null;
	// Consecutive direct-route upgrade hang-ups (3 = the server took the hotfix).
	directHangups = 0;
	// Did the CURRENT socket ever open? Tells a dial failure from a drop.
	dialOpened = false;
	// The current socket's two milestones on the relay route: ANSWERED (a first
	// Rust+ response: it counts as connected, the back-online row and the
	// greeting go) and PROVEN (answered AND open 60s: only then does the backoff
	// ladder reset). A relay that answers once and drops, or never answers,
	// therefore keeps climbing the ladder instead of redialling at its floor.
	socketAnswered = false;
	socketProven = false;
	socketOpenedAt = 0;
	// Last Rust+ response on the CURRENT socket. Proof needs a recent one: a
	// hibernating bot's socket that answered once and then went silent would
	// otherwise be "proven" at 60s (its 150s stall had not fired yet), reset
	// the ladder, stall at 150s and redial at the floor, forever.
	lastResponseAt = 0;
	// THIS bot's Rust+ account token (per bot, never per account: the backend
	// picks it — the owner's own — see connectionRoute.setAuthToken). Never logged.
	authToken = null;
	// The account token the current relay dial used (to mark it on a 403).
	// Never logged.
	dialToken = null;
	// BattleMetrics' answer for a bot that cannot connect ("online" /
	// "offline" / "unknown"), refreshed at most every 5 min while down.
	serverStatus = null;
	bmStatus = null;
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
	// online -> release the shared map feed, pause BM tracking, team poll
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
		opts = {},
	) {
		this.botId = botId;
		this.server = server || null;
		this.port = port || null;
		// Relay id + stored name ride the /bots/start payload (see BotManager.startServer).
		this.serverId = (opts && opts.serverId) || null;
		this.storedName = (opts && opts.name) || null;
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
		// Before the first dial below. A token for another Steam account than this
		// pairing's is not held (the bot reads relink_needed).
		if (opts && opts.authToken) {
			this.setAuthToken(opts.authToken, { wake: false, onUnusable: "clear" });
		}
		// Persisted last-teammate-online stamp (also on the /bots/start payload).
		// Stale by >24h -> boot straight into hibernation: no marker feed, no BM
		// polling, until the 1/min team poll sees someone online again.
		this.hibernation = initHibernation(lastTeamOnlineAt, Date.now());
		if (this.hibernation.hibernating) {
			this.log.info(
				`starting hibernated (no teammate online since ${new Date(this.hibernation.lastTeamOnlineAt).toISOString()})`,
			);
		}
		// The map (monuments, dimensions, JPEG) is server-global, so it comes from
		// a feed shared by every bot on this game server rather than one fetch per
		// bot. A hibernating bot doesn't take a feed at all (exitHibernation
		// re-acquires one), so it can never be the reason the shared feed ticks.
		// Keyed `relay:<serverId>` for relay bots, `ip:port` for legacy ones.
		this.feed =
			!this.hibernation.hibernating && botManager && botManager.getMapFeed
				? botManager.getMapFeed(serverKeyOf(this))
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
		this.refreshConnState();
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
			// protobuf-decoded twice — the hottest being the 1.5s team poll,
			// which is the single biggest CPU line in the process. The only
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
	//
	// Returns false (and builds nothing) when the bot may not dial right now:
	// no address at all, or on the relay route a closed gate, an unusable
	// account token, a full account socket cap or a spent stack-wide dial
	// budget (connectionRoute.planDial). The connection checker retries on its
	// next tick; the connection state says why in the meantime.
	initConnection() {
		if (this.stopped) return false;
		const plan = this.planDial();
		if (!plan.ok) {
			this.refreshConnState();
			return false;
		}
		this.lastConnectAttempt = Date.now();
		this.dialOpened = false;
		this.socketAnswered = false;
		this.socketProven = false;
		this.socketOpenedAt = 0;
		this.lastResponseAt = 0;
		this.dialToken = plan.token || null;
		this.rustplus = new RustPlus(
			this.server,
			this.port,
			this.playerId,
			this.playerToken,
		);
		// This socket, for the handlers below: an event or response from an older
		// instance must never be read as news about the current one.
		const rp = this.rustplus;
		// Route: the relay URL + auth subprotocols, or (direct) the egress
		// selection — which source IP this socket leaves through, sticky per bot
		// (a reconnect keeps its IP, see rustplus/egressPool.js). The agent rides
		// `wsOptions`, which the patch-proto.js edit makes the library pass into
		// its websocket constructor. Relay sockets never take a proxy agent.
		this.applyRoute(plan);
		// Count every outgoing request against the game server's token buckets.
		// Assigning on the INSTANCE shadows the prototype method, so the library's
		// internal this.sendRequest() calls (sendTeamMessage, getInfo, …) hit the
		// wrapper too — one hook covers every call site in the repo, including the
		// shared MapFeed fetching through this bot as delegate. Tracking must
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
			// call site in the repo at once — including the shared MapFeed's
			// fetches while this bot is the delegate.
			//
			// The first response on a socket is also what PROVES it (relay route:
			// an open socket alone is not proof, see onSocketOpen).
			return origSendRequest(
				data,
				callback
					? this.guardResponse((message) => {
							this.noteSocketResponse(rp);
							return callback(message);
						}, kind)
					: callback,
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
		//
		// noteSocketError classifies a failed DIAL (relay 401/403/404/429/5xx,
		// direct hang-up vs refused) and treats an error on an OPEN socket as an
		// ordinary drop. It is still the listener that keeps the emit from throwing.
		this.rustplus.on("error", (err) =>
			this.guard("socket error handler", () => this.noteSocketError(err)),
		);
		this.rustplus.on("disconnected", () => {
			if (this.stopped || rp !== this.rustplus) return;
			// A relay socket that closes before a single Rust+ response was never a
			// connection: it is a failed dial, with the normal backoff (the ladder
			// was not reset at open). Treating it as up-then-down was a redial
			// storm, bounded only by the stack-wide dial budget, plus a back-online/
			// offline chat-log row pair per cycle.
			if (this.dialOpened && !this.socketAnswered && this.routeOf() === "relay") {
				this.noteDialFailure({
					code: "RELAY_CLOSED_EARLY",
					message: "relay closed the socket before any Rust+ response",
				});
			} else {
				this.noteDown("socket closed");
			}
			this.refreshConnState();
		});
		this.rustplus.on("connected", () => this.onSocketOpen(rp));

		try {
			this.rustplus.connect();
		} catch (err) {
			this.noteDown(err.message);
		}
		return true;
	}

	// The websocket opened.
	//
	// Direct route: unchanged — an open socket has always counted as up, so the
	// whole outage bookkeeping (back-online row, greeting, backoff reset) runs
	// here. Relay route: an OPEN proves nothing (the relay can accept an upgrade
	// and then close it or never answer). The row and the greeting wait for the
	// first Rust+ response on this socket (noteSocketResponse); the backoff
	// reset waits until it has answered AND stayed open 60s (markSocketProven).
	// startUp() runs on open either way: it sends the requests that answer.
	onSocketOpen(rp) {
		if (this.stopped || rp !== this.rustplus) return;
		this.dialOpened = true;
		this.socketOpenedAt = Date.now();
		// Fresh link, fresh liveness clock — a stale stamp from the previous
		// socket must not trip the stall guard on a connection that just came up.
		this.lastAliveAt = Date.now();
		const relay = this.routeOf() === "relay";
		let answered = null;
		if (relay) {
			this.log.debug(
				`relay socket open (${this.endpointLabel()}) - waiting for the first Rust+ response`,
			);
			this.refreshConnState();
		} else {
			answered = this.markSocketAnswered(rp);
			this.markSocketProven(rp);
		}

		// startUp() first so the team-chat listener is attached before the greeting
		// is sent — otherwise the greeting's echo races the listener and the
		// "Rustbot started!" status line is sometimes dropped from the Discord mirror.
		this.startUp();

		// ONLY a genuine cold start greets the team. Re-announcing on every reconnect
		// meant the game server's nightly restart read in team chat exactly like the
		// bot had crashed and come back — it hadn't; the SERVER had. The reconnect is
		// in the log, where that belongs. (Relay: greeted on the first answer.)
		if (answered && answered.first) this.sendTeamMessage("Rustbot started!");
	}

	// A Rust+ response arrived on socket `rp`. The first one on a relay socket
	// makes it a connection; one that lands after 60s open also proves it.
	noteSocketResponse(rp) {
		if (this.stopped || rp !== this.rustplus) return;
		this.lastResponseAt = Date.now();
		if (!this.socketAnswered) {
			const answered = this.markSocketAnswered(rp);
			if (answered && answered.first) this.sendTeamMessage("Rustbot started!");
		}
		this.maybeProveSocket(rp);
	}

	// Answered AND open 60s -> the backoff ladder resets. There is no
	// time-only proof: a socket that never answers never resets anything.
	maybeProveSocket(rp, now = Date.now()) {
		if (this.socketProven || !this.socketAnswered || !this.socketOpenedAt) return;
		if (now - this.socketOpenedAt < RustPlusBot.RELAY_PROVEN_AFTER_MS) return;
		// The answer must be RECENT, not just "some answer, once": see lastResponseAt.
		if (!this.lastResponseAt || now - this.lastResponseAt > RustPlusBot.STALL_MS) return;
		this.markSocketProven(rp);
	}

	// The outage is over for the user: log the recovery, write the back-online
	// row, count as connected. Does NOT reset the backoff ladder (see
	// markSocketProven). Once per socket. Returns {first} or null.
	markSocketAnswered(rp) {
		if (this.stopped || rp !== this.rustplus || this.socketAnswered) return null;
		this.socketAnswered = true;
		const first = !this.everConnected;
		const downMs = this.downSince ? Date.now() - this.downSince : 0;
		const attempts = this.reconnectAttempts;
		this.everConnected = true;
		this.downSince = null;
		this.lastAliveAt = Date.now();
		this.noteConnected();

		this.log.info(
			first
				? `connected to ${this.endpointLabel()} (route=${this.routeOf()})`
				: `reconnected to ${this.endpointLabel()} after ${formatDuration(downMs)} down (${attempts} attempt${attempts === 1 ? "" : "s"})`,
		);
		// No "back online" row while the pairing latch holds — those
		// reconnects are the reprobe's own dials, not server recoveries.
		if (!first && !this.pairingBroken) {
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: `Server back online - was down ${formatDuration(downMs)}`,
			});
		}
		return { first };
	}

	// The socket has earned a fresh backoff ladder. Once per socket.
	markSocketProven(rp) {
		if (this.stopped || rp !== this.rustplus || this.socketProven) return false;
		this.socketProven = true;
		this.reconnectAttempts = 0;
		// Clear the backoff deadline too, or a later drop would be held off by
		// the schedule of the outage that just ended.
		this.nextDialAt = 0;
		return true;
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
				: `cannot reach ${this.endpointLabel()} (${reason}) - retrying`,
		);
		// While the pairing latch holds, socket drops are routine (the server may
		// kill an unpaired client's connection on a short clock, and the reprobe
		// redials twice an hour) — the operator log line above is enough; a chat
		// row per cycle is how one bot collected 2500+ junk rows.
		if (this.pairingBroken) return;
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
		// rustplus.js builds its websocket inside protobuf.load().then(), so a
		// teardown in that window finds no socket to close, and the promise
		// later opened an untracked one on this detached instance (a relay
		// socket while the gate was tripped, among others). patch-proto.js makes
		// connect() return before building it when this is set.
		old.cancelled = true;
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
	// A relay socket that has ANSWERED and stayed open this long resets the
	// backoff ladder (markSocketProven). There is no time-only proof.
	static RELAY_PROVEN_AFTER_MS = 60000;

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
		// A REJECTED pairing makes BOTH branches below meaningless. Silence: the
		// bot has stopped polling, so "no responses for 30s" is the correct
		// steady state, not a fault. A dead socket: a server that refuses the
		// pairing may also kill the connection on a short clock (Rustopia
		// 2026-08: every ~95s, for two weeks) — the backoff redial loop here
		// churned a chat-row pair per cycle, 2500+ junk rows on one bot. While
		// latched, the half-hour reprobe owns the socket; nothing here checks
		// or dials.
		if (this.pairingBroken) return;
		let rp = this.rustplus;
		let ws = rp && rp.websocket;

		if (rp && ws && rp.isConnected()) {
			// Half-open guard: "connected" is only trusted while responses flow.
			// Without this, a server whose reboot never closed our TCP link reads
			// as up for the whole outage, and the eventual RST logs it as "down 1s".
			const stallMs = this.hibernating
				? RustPlusBot.HIBERNATE_STALL_MS
				: RustPlusBot.STALL_MS;
			if (Date.now() - this.lastAliveAt <= stallMs) {
				// Answered and now 60s open: the ladder resets (a hibernating bot
				// answers only once a minute, so this tick is its proof point).
				this.maybeProveSocket(rp);
				return; // healthy
			}
			// Stalled. Torn down here; the redial below goes through the backoff
			// like any other drop. It used to redial IMMEDIATELY, which against a
			// relay that opens sockets and never answers was a storm bounded only
			// by the stack-wide dial budget. A relay socket that never answered at
			// all is a failed dial, not a lost connection.
			if (this.routeOf() === "relay" && !this.socketAnswered) {
				this.noteDialFailure({
					code: "RELAY_SILENT",
					message: `no Rust+ response for ${Math.round(stallMs / 1000)}s on a fresh relay socket`,
				});
			} else {
				this.noteDown(
					`no responses for ${Math.round(stallMs / 1000)}s (half-open socket)`,
				);
			}
			this.cleanupRustplusInstance();
			rp = null;
			ws = null;
		} else if (
			ws &&
			ws.readyState === 0 && // CONNECTING
			Date.now() - (this.lastConnectAttempt || 0) < RustPlusBot.CONNECT_GRACE_MS
		) {
			return; // handshake still in flight — let it finish
		}
		// A handshake that never answered within the grace is a dial failure
		// too (a timeout), and the only place one surfaces: ws has no handshake
		// timeout of its own and the teardown below removes its listeners.
		// Recorded once per socket: it can linger here for several ticks while
		// the backoff (or the relay dial budget) holds the next dial, and a late
		// handshake may still land and connect as it always could.
		if (ws && ws.readyState === 0 && !this.dialOpened && !rp.dialTimeoutNoted) {
			rp.dialTimeoutNoted = true;
			this.noteDialTimeout();
		}

		// No socket was ever built and no outage is open: the constructor's dial
		// was HELD (relay gate not read yet at boot, no account token, account
		// cap) rather than failed. That is not "the server is down" and gets no
		// outage clock or admin-log row; the connection state says why instead.
		const deferredFirstDial = !rp && this.downSince == null;
		if (!deferredFirstDial) this.noteDown("socket down");
		// 60s into an outage with a non-auth cause, ask BattleMetrics (through
		// the gateway) whether the game server is up at all.
		this.maybeCheckServerStatus();
		this.refreshConnState();

		// Back off between dials. A restarting game server is gone for ~5 minutes; the
		// old fixed-5s loop spent that budget on ~60 pointless dials.
		//
		// The deadline is stamped ONCE per attempt rather than recomputed on every
		// 5s tick. reconnectDelay jitters now, and re-rolling it each tick would
		// make the effective wait the MINIMUM across many draws — which collapses
		// the spread back to roughly the floor and undoes the point of it.
		const now = Date.now();
		if (now < (this.nextDialAt || 0)) return;

		// May we dial at all? A blocked relay dial (gate, token, account cap,
		// dial budget) is not an attempt: it spends no backoff step and tears
		// nothing down, it just waits for the next tick.
		if (!this.planDial({ consume: false }).ok) return;

		this.reconnectAttempts++;
		const delay = this.redialDelay(this.reconnectAttempts);
		this.nextDialAt = now + delay;
		if (
			this.downSince != null &&
			now - this.lastDownLog >= RustPlusBot.DOWN_LOG_THROTTLE_MS
		) {
			this.lastDownLog = now;
			const why = this.lastFailure ? ` - last failure: ${this.lastFailure.detail}` : "";
			this.log.warn(
				`still down after ${formatDuration(now - this.downSince)} ` +
					`(${this.reconnectAttempts} attempts, next retry in ${Math.round(delay / 1000)}s` +
					`, route=${this.routeOf()})${why}`,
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

	pushServerName(attempt = 0) {
		Promise.resolve(
			this.botManager.sendNameUpdate(this.botId, this.serverName),
		).then((ok) => {
			if (ok || attempt >= 3 || this.stopped) return;
			this.later(() => this.pushServerName(attempt + 1), 15000);
		});
	}

	stop() {
		if (this.stopped) return;
		this.stopped = true;

		// Free this bot's egress slot (stop() is the one terminal teardown
		// path, so every stop route frees it exactly once).
		if (this.botManager && typeof this.botManager.egressRelease === "function") {
			this.botManager.egressRelease(this.botId);
		}
		// ...and its account's relay socket slot (relayGate.js), same reason.
		if (this.botManager && typeof this.botManager.relayRelease === "function") {
			this.botManager.relayRelease(this.botId);
		}

		// The tracker's 60s poll was NEVER stopped — playerTracker.stop() existed but had
		// no caller. Every stopped or re-paired bot left one running forever, pinning the
		// bot it belonged to in memory. (Its poll early-returns on a dead socket, so it
		// wasn't calling BattleMetrics — but nothing about that was on purpose.)
		if (this.playerTracker) this.playerTracker.stop();
		if (this.groupTracker) this.groupTracker.stop();

		for (const timer of this.timers) clearTimeout(timer);
		this.timers.clear();

		if (this.feed) {
			if (this.botManager && this.botManager.releaseMapFeed) {
				this.botManager.releaseMapFeed(this);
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

	// Team polling is PER BOT (each bot watches its own team) at 1.5s — the
	// bot's whole idle token drain now that the marker poll is gone (see
	// apiLedger.js); 1s ran at 67% of the server's sustained refill. While
	// hibernating the same interval only fires the poll once a minute — it stays
	// armed because it IS the wake sensor (the first teammate seen online again
	// ends hibernation).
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

	// Item id -> display name, for the TC upkeep contents. "unknown" rather than
	// a throw: an unrecognised id is a Rust update, not a reason to kill a poll.
	getItemNameById(itemId) {
		const item = this.allItems.find((obj) => obj.itemId == itemId);
		return item ? item.itemName : "unknown";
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
	// stops the shared map feed IF this bot was its last subscriber;
	// another user's bot on the same game server keeps the feed alive for
	// themselves, untouched. The BattleMetrics roster poll pauses via
	// PlayerTracker's hibernating gate, so the bm-gateway simply stops being
	// asked about this server (cache expires, zero upstream calls remain).
	// Interactive commands (!track, !wipe, Discord-issued lookups) still work —
	// only background polling sleeps.
	enterHibernation() {
		if (this.feed) {
			this.botManager.releaseMapFeed(this);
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

	// A teammate is back: rebuild what sleep released. getMapFeed hands back
	// the live shared feed if another bot kept it running (we just re-join), or
	// a fresh one whose silent seed pass swallows the hibernation gap's marker
	// churn instead of replaying it as announcements. The wake stays silent when
	// the sleep was silent too (a boot straight into hibernation) — announcing
	// a hibernation the team never heard about would only confuse.
	exitHibernation() {
		if (!this.feed && this.botManager && this.botManager.getMapFeed) {
			this.feed = this.botManager.getMapFeed(serverKeyOf(this));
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

			// Per-wipe scratch state: the alerted TCs are keyed by dead ids now.
			this.upkeepAlerted = new Set();
			this.lastPairedId = null;
			this.lastPairedAt = 0;
			// clearDevices() emptied both the registry and every group — the web
			// panel must empty with it, not keep drawing dead switches.
			this.deviceStates = [];
			this.noteDevicesChanged();
			this.noteDeviceGroupsChanged({});
			// The map itself is new: fresh mapSize/seed for grid math right away.
			if (info) this.serverInfo = info;
			// The shared map (monuments, dimensions, JPEG) belongs to the old world —
			// drop it so the feed refetches. Idempotent across the server's bots.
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

	// rpRequest's give-up timer. MUST be a static on the CLASS (tests shorten
	// it): the mixin files export their constants onto the prototype, which
	// this read never sees — the 2026-08 split parked this value in
	// deviceMaintenance.js's exports and setTimeout(undefined) means ~1ms, so
	// every Rust+ read on the split build resolved null before the server
	// could answer.
	static ENTITY_INFO_TIMEOUT_MS = 8000;

	// Device-scan pacing (deviceMaintenance.scanDevices): batch size and gap
	// sized so a full scan stays under the game server's 3/s per-player refill
	// with the 1.5s team poll running beside it — 5 reads per 2.5s is 2/s,
	// leaving the poll's ~0.67/s inside the refill. A single burst instead
	// gets its tail silently dropped once a base passes ~25 devices.
	static DEVICE_SCAN_BATCH = 5;
	static DEVICE_SCAN_GAP_MS = 2500;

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

// The command surfaces and the dashboard's caches live in their own files and
// are mixed in here. They are methods, not helpers: each one reads and writes
// this bot's state and answers in its team chat, so `this` has to stay the bot.
// What the split buys is that RustPlusBot itself is now about the CONNECTION —
// dialling, staying up, the team poll, chat, pairing and wipes — instead of
// also being every leaf command in the product.
//
// Applied by PROPERTY DESCRIPTOR, not Object.assign. Object.assign EVALUATES
// getters at assign time and copies the resulting value: pairingProbe's
// `get pairingBroken()` became the constant `false` on the prototype, so from
// the mixin split until 2026-08-14 the whole latch read as never-latched -
// stats showed pairingRejected:false on genuinely rejected bots, the latch's
// quiet mode never engaged, and the reject retry loop ran a 3s getInfo cycle
// forever (~39/min measured on prod). Descriptors copy the getter itself.
for (const mixin of [
	require("./deviceCommands.js"),
	require("./deviceMaintenance.js"),
	require("./trackGroupCommands.js"),
	require("./dashboardState.js"),
	require("./chatSend.js"),
	require("./pairingProbe.js"),
	require("./connectionRoute.js"),
]) {
	Object.defineProperties(
		RustPlusBot.prototype,
		Object.getOwnPropertyDescriptors(mixin),
	);
}

module.exports = RustPlusBot;
