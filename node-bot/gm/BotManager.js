const path = require("path");
const RustPlusBot = require("../rustplus/RustPlusBot.js");
const MarkerFeed = require("./MarkerFeed.js");
const CameraHub = require("./CameraHub.js");
const FeedStateStore = require("./feedStateStore.js");
const {
	buildDashboardSnapshot,
	mapVersionOf,
	mapMetaOf,
} = require("./dashboardSnapshot.js");
const { RustMapsOverlays, isKnownLayer } = require("./rustmapsOverlay.js");
const { deviceRows, groupCount } = require("./devicesSnapshot.js");
const { connectionUptime } = require("../fcm/mcsHeartbeat.js");
const { makeLog } = require("../util/log.js");
const { TokenBucket } = require("../util/tokenBucket.js");

const log = makeLog("manager");

class BotManager {
	runningServers = {};
	// userId -> live FCM client. Only ever holds CONNECTED clients.
	fcmConnections = {};
	// userId -> in-flight start promise, so concurrent "on" pushes coalesce
	// instead of each building a client (see startFCMConnection).
	fcmStarting = {};
	// userId -> identity token for the current start attempt. A stop, or a newer
	// start, clears it so an older connect that finishes late is discarded rather
	// than installed.
	fcmStartTokens = {};
	discordConnections = {};
	// serverKey (ip:port) -> shared MarkerFeed. One marker poll per GAME
	// SERVER regardless of how many bots run on it.
	markerFeeds = {};
	// RustMaps CDN overlays (node-spawn heatmap etc.) for the live map. One
	// BM call + one CDN GET per wipe, cached by rustmaps mapid (see
	// rustmapsOverlay.js). Process-wide like mapImageCache.
	// Overlays live on disk (the feed_state volume) keyed by rustmaps mapid, so
	// a map costs ONE content-CDN download ever rather than one per process. The
	// boot prune only clears maps that have since been wiped away.
	rustmapsOverlays = new RustMapsOverlays({ log: makeLog("rustmaps") });
	// channelId -> traffic budget for the Discord bridge. Only ever keyed on a
	// channel that resolves to a running bot, so it cannot be grown by a caller.
	discordBudgets = {};
	// channelId -> when we last told that channel it was going too fast.
	discordThrottleNoticeAt = {};
	// Rust+ camera sessions (PoC, /camtest — see gm/CameraHub.js). One per bot,
	// because the protocol's cameraUnsubscribe carries no id and a connection can
	// therefore hold only one subscription.
	cameraHub = new CameraHub(this);

	constructor() {}

	// One-line health snapshot for the heartbeat in index.js.
	//
	// It counts live TRACKER POLLS and MARKER FEEDS independently of bots on purpose:
	// those are the things that used to outlive the bot that owned them. If `trackers`
	// ever exceeds `bots`, or `feeds` exceeds the number of distinct servers, something
	// leaked a timer — and the heartbeat makes that visible in the log within 5 minutes
	// instead of never.
	health() {
		const bots = Object.values(this.runningServers).filter(Boolean);
		const connected = bots.filter(
			(b) => b.rustplus && b.rustplus.websocket && b.rustplus.isConnected(),
		).length;
		const trackers = bots.filter(
			(b) => b.playerTracker && b.playerTracker.interval,
		).length;
		const feeds = Object.values(this.markerFeeds).filter(
			(f) => f && f.interval,
		).length;
		const timers = bots.reduce(
			(n, b) => n + (b.timers ? b.timers.size : 0),
			0,
		);
		return {
			bots: bots.length,
			connected,
			down: bots.length - connected,
			trackers,
			feeds,
			timers,
			fcm: Object.keys(this.fcmConnections).length,
			// Counted separately because they used to be assumed equal: `fcm` is how
			// many listeners we THINK we have, `fcmLive` is how many hold a connected
			// socket. A heartbeat reading fcm=3 fcmLive=0 is the line that would have
			// ended the 2026-07-22 hunt in seconds.
			fcmLive: Object.values(this.fcmConnections).filter((c) => c && c.rpmLive)
				.length,
		};
	}

	getMarkerFeed(serverKey) {
		if (!this.markerFeeds[serverKey]) {
			// Lazy singleton store: feed event history (!heli/!cargo answers,
			// armed loot timers, in-flight events) survives restarts/redeploys.
			// FEED_STATE_FILE points at the docker volume in compose; the local
			// fallback keeps dev runs working with no env at all.
			if (!this.feedStore) {
				this.feedStore = new FeedStateStore(
					process.env.FEED_STATE_FILE ||
						path.join(__dirname, "..", "data", "feedState.json"),
				);
			}
			this.markerFeeds[serverKey] = new MarkerFeed(serverKey, {
				restore: this.feedStore.get(serverKey),
				onEventState: (state) => this.feedStore.put(serverKey, state),
			});
		}
		return this.markerFeeds[serverKey];
	}

	releaseMarkerFeed(bot) {
		const key = `${bot.server}:${bot.port}`;
		const feed = this.markerFeeds[key];
		if (!feed) return;
		feed.unsubscribe(bot);
		if (feed.size === 0) delete this.markerFeeds[key];
	}

	setWss(wss) {
		this.wss = wss;
	}

	setDiscord(discord) {
		this.discord = discord;
	}

	setRest(rest) {
		this.rest = rest;
	}

	setFCMListener(fcm) {
		this.fcm = fcm;
	}

	// Device registry lives in the backend (deviceId -> deviceName per bot). These
	// proxies resolve to booleans/data so callers only announce what actually persisted.
	addDevice(botId, deviceName, deviceId) {
		return this.rest.addDevice(botId, deviceId, deviceName);
	}

	removeDevice(botId, deviceId) {
		return this.rest.removeDevice(botId, deviceId);
	}

	clearDevices(botId) {
		return this.rest.clearDevices(botId);
	}

	// Device groups: { groupName -> { devices: [id], on: bool } } per bot.
	getDeviceGroups(botId) {
		return this.rest.getDeviceGroups(botId);
	}

	setDeviceGroups(botId, deviceGroups) {
		return this.rest.setDeviceGroups(botId, deviceGroups);
	}

	// Per-bot wipe fingerprint (see rustplus/wipeDetect.js): {} = no baseline yet,
	// undefined = backend unreachable.
	getWipeState(botId) {
		return this.rest.getWipeState(botId);
	}

	setWipeState(botId, wipeState) {
		return this.rest.setWipeState(botId, wipeState);
	}

	// Persisted !track list — proxied to the backend like devices.
	getTrackedPlayers(botId) {
		return this.rest.getTrackedPlayers(botId);
	}

	saveTrackedPlayers(botId, trackedPlayers) {
		this.rest.saveTrackedPlayers(botId, trackedPlayers);
	}

	// Persisted !watch list — same backend proxy contract.
	getWatchedItems(botId) {
		return this.rest.getWatchedItems(botId);
	}

	saveWatchedItems(botId, watchedItems) {
		this.rest.saveWatchedItems(botId, watchedItems);
	}

	// Persisted map groups (dashboard "add group") — same backend proxy contract.
	getTrackedGroups(botId) {
		return this.rest.getTrackedGroups(botId);
	}

	saveTrackedGroups(botId, trackedGroups) {
		this.rest.saveTrackedGroups(botId, trackedGroups);
	}

	// Full deviceId -> deviceName map for this bot (used by !upkeep to scan monitors).
	getDevices(botId) {
		return this.rest.getDevices(botId);
	}

	getCurrentStatus() {
		return this.getStatus();
	}

	sendStatusUpdate() {
		this.wss.sendStatusUpdate(this.getStatus());
	}

	// The backend re-pushes /bots/start for every cached running bot each time its
	// websocket to us reconnects. Starting must therefore be idempotent: stacking a
	// second RustPlusBot for the same botId leaves the old one's timers running
	// forever — every event/announcement sent N times (the server dedupes the copies,
	// which reads as "messages get refused"), Discord mirrored N times, and
	// BattleMetrics polled N times over (which got this host IP-banned).
	// `origin` says WHY this start happened — "ui" (dashboard/admin button), "fcm"
	// (a server pairing arrived), "restore" (backend re-pushing running bots after a
	// reconnect) or "unknown" from an older caller. It exists because every start
	// looks identical from outside: one "Rustbot started!" line in team chat, and no
	// way to tell a user pressing Start from a pairing landing. Working out which of
	// the two happened on 2026-07-22 took a full forensic pass over Mongo and still
	// ended ambiguous.
	startServer(botId, serverIp, serverPort, steam, token, discordChannelId, teamTimesEnabled, lastTeamOnlineAt, teamLastOnline, origin) {
		const why = origin || "unknown";
		const existing = this.runningServers[botId];
		if (existing) {
			// Re-pairing the same server issues fresh credentials (new playerToken):
			// the backend re-uses the bot doc and re-pushes /start, so a live instance
			// with STALE creds must be torn down and rebuilt — its reconnect loop
			// would otherwise keep dialing with the dead token forever.
			const credsChanged =
				String(existing.playerId) !== String(steam) ||
				String(existing.playerToken) !== String(token);
			if (!credsChanged) {
				log.info(
					`bot ${botId} start (origin=${why}) - already running with the same credentials, keeping existing instance`,
				);
				if (discordChannelId) existing.setDiscordChannel(discordChannelId);
				// The doc is authoritative for the persisted toggle (every in-chat
				// flip is pushed there) — re-apply so a failed persist can't drift.
				if (teamTimesEnabled !== undefined) {
					existing.teamTimesEnabled = !!teamTimesEnabled;
				}
				// lastTeamOnlineAt and teamLastOnline are deliberately NOT
				// re-applied: the running instance's in-memory clocks are fresher
				// than the doc (its stamps are throttled to 30-min heartbeats,
				// and this re-push happens on every backend reconnect).
				this.sendStatusUpdate();
				return;
			}
			// The rebuild is the one moment this bot cannot receive an FCM event: it is
			// out of runningServers between stop() and the assignment below, so a device
			// pairing landing in this window is dropped by botForFCMEvent. Say so, since
			// pairing a server and pairing its devices happen seconds apart in practice.
			log.info(
				`bot ${botId} start (origin=${why}) - credentials changed, tearing down and rebuilding ` +
					`(FCM events for this bot are dropped until it is back)`,
			);
			if (!discordChannelId) discordChannelId = existing.discordChannel;
			existing.stop();
		} else {
			log.info(`bot ${botId} start (origin=${why}) - fresh instance`);
		}
		this.runningServers[botId] = new RustPlusBot(
			botId,
			serverIp,
			serverPort,
			steam,
			token,
			this,
			discordChannelId,
			teamTimesEnabled,
			lastTeamOnlineAt,
			teamLastOnline,
		);
		this.sendStatusUpdate();
	}

	stopServer(botId) {
		if (this.runningServers[botId]) {
			this.runningServers[botId].stop();
			// delete, not = null. A nulled entry keeps its key forever, so the map
			// only ever grew: every health pass, status list and runtime snapshot
			// walks the full key set, and with public churn that set is unbounded
			// tombstones. Every consumer already guards with a truthiness check or
			// .filter(Boolean), so an absent key reads exactly like a null one.
			delete this.runningServers[botId];
			this.sendStatusUpdate();
		} else {
			log.warn("tried stopping unknown bot:", botId);
		}
	}

	// Graceful shutdown (SIGTERM from docker stop / redeploy): tear down every
	// Rust+ socket and FCM connection so the game servers see clean disconnects
	// instead of zombie sessions that linger into the next container's start.
	shutdown() {
		log.info("shutting down: stopping all bots and FCM listeners");
		// Drop any camera subscription first: while one is live the game server is
		// streaming rays at 20Hz, and a redeploy should not leave that running.
		if (this.cameraHub) void this.cameraHub.stop();
		// A debounced feed-state write may still be pending — land it now, this
		// is exactly the restart the persistence exists for.
		if (this.feedStore) this.feedStore.flush();
		// Same for the rustmaps refs: losing a debounced write here would cost a
		// BattleMetrics call per server on the very next boot.
		if (this.rustmapsOverlays && this.rustmapsOverlays.disk) {
			this.rustmapsOverlays.disk.flushRefs();
		}
		for (const [botId, bot] of Object.entries(this.runningServers)) {
			if (!bot) continue;
			try {
				bot.stop();
			} catch (err) {
				log.warn(`stopping bot ${botId} failed:`, err.message);
			}
		}
		this.runningServers = {};
		// Redeploys are the one teardown nobody presses a button for, so say what
		// happened to each listener and why nothing is lost by it.
		//
		// Google does NOT end up believing we are still connected: `client.destroy()`
		// calls `socket.destroy()`, so the TCP connection is torn down by the kernel
		// and Google sees the close immediately. Even when it cannot be clean (a
		// SIGKILL, a dead host, a cut network), the worst case is that Google holds a
		// half-open stream until its own ~28-minute heartbeat reaps it — and pushes
		// aimed at it are BUFFERED, not dropped. We always log in with an empty
		// persistent-id list, so the next login replays the buffered tail; stalePush.js
		// is what stops that replay re-announcing old pairings and stale raid alarms.
		const fcmCount = Object.keys(this.fcmConnections).length;
		if (fcmCount) {
			log.info(
				`closing ${fcmCount} fcm listener(s) for shutdown/redeploy - the sockets close ` +
					`at the OS level so Google sees it at once; anything it buffers meanwhile ` +
					`replays on the next login`,
			);
		}
		for (const [userId, client] of Object.entries(this.fcmConnections)) {
			try {
				log.info(
					`fcm listener CLOSED for user ${userId} after ${connectionUptime(client)} - ` +
						`process shutdown/redeploy`,
				);
				client.destroy();
			} catch (err) {
				log.warn(`destroying FCM connection for ${userId} failed:`, err.message);
			}
		}
		this.fcmConnections = {};
		// Any start still connecting is now obsolete: dropping the tokens makes it
		// discard its client on arrival instead of registering a listener into a
		// process that is shutting down.
		this.fcmStartTokens = {};
		this.fcmStarting = {};
	}

	getServerName(botId) {
		return this.runningServers[botId].serverName;
	}

	getStatus() {
		// The null-filter is kept: stopServer deletes now, but a bot torn down by
		// an older code path (or mid-rebuild in startServer) can still leave one.
		return Object.keys(this.runningServers).filter(
			(id) => this.runningServers[id],
		);
	}

	// Runtime snapshot for the admin panel (backend proxies GET /stats here).
	// Everything read-only and cheap: no Rust+ or gateway calls are made.
	getRuntimeStats() {
		const bots = Object.entries(this.runningServers)
			.filter(([, bot]) => bot)
			.map(([botId, bot]) => {
				const tracker = bot.playerTracker;
				return {
					botId,
					server: `${bot.server}:${bot.port}`,
					serverName: bot.serverName,
					wsConnected: !!(
						bot.rustplus &&
						bot.rustplus.websocket &&
						bot.rustplus.isConnected()
					),
					discordBound: !!bot.discordChannel,
					// 24h without a teammate online — feed released, BM poll paused,
					// team poll at 1/min (see rustplus/hibernation.js).
					hibernating: !!bot.hibernating,
					// The game server is refusing sends (message_not_sent) — some
					// servers block chat while the paired account is offline
					// (rustplus/chatMute.js). Announcements mirror to Discord.
					chatMuted: !!(bot.chatMute && bot.chatMute.active),
					chatMutedSince: (bot.chatMute && bot.chatMute.since) || null,
					// The game server refuses the PAIRING itself (getInfo -> not_found).
					// wsConnected stays true for these — Rust+ has no login, so the
					// socket is happy while every request is rejected. Without this
					// column such a bot is indistinguishable from a healthy one.
					pairingRejected: !!bot.pairingBroken,
					pairingError: bot.pairingBroken ? bot.pairing.error : null,
					pairingSince: bot.pairingBroken ? bot.pairing.since || null : null,
					trackedCount: tracker ? tracker.tracked.size : 0,
					bmServerId: tracker ? tracker.bmServerId : null,
					bmBlocked: tracker ? tracker.bmBlocked() : false,
					bmBlockKind: tracker ? tracker.bmBlockKind : null,
					// Rust+ API usage vs the game server's token buckets (apiLedger.js).
					rustplus: bot.apiLedger ? bot.apiLedger.snapshot() : null,
				};
			});
		return {
			now: Date.now(),
			bots,
			// Per GAME SERVER, which is the grain the scarce resources are keyed on.
			//
			// MEASURED 2026-07-29 against a real Rust server (build 2631, staging
			// branch, RCON + a connection sweep): the game server accepts exactly
			// **5 concurrent Rust+ websockets per SOURCE IP**, and refuses the 6th
			// outright — not a throttle, a rejected upgrade. Verified per-IP rather
			// than global by holding 5 from 127.0.0.1 while a second source address
			// opened more at the same time. `app.maxconnectionsperip` reads 5 but
			// editing it at runtime changes nothing, so treat 5 as fixed.
			//
			// Every bot is one websocket and every bot on this host shares one
			// egress IP, so `connections` here IS the platform's hard ceiling for
			// that server: at 5 it is full, and the only thing that raises it is a
			// second egress IP. That is why this rollup exists — the per-bot
			// `rustplus` snapshots above model the per-PLAYER token bucket, which
			// (at 5 bots x ~1.33 tok/s vs a 15 tok/s per-IP refill, ~44%) can never
			// be the binding limit. Count connections, not tokens.
			servers: Object.values(
				bots.reduce((acc, b) => {
					const s = (acc[b.server] ??= {
						serverKey: b.server,
						serverName: b.serverName,
						connections: 0,
						connected: 0,
						maxConnectionsPerIp: RustPlusBot.MAX_CONNECTIONS_PER_IP,
						tokensPerMin: 0,
						callsPerMin: 0,
					});
					s.connections += 1;
					if (b.wsConnected) s.connected += 1;
					if (b.rustplus) {
						s.tokensPerMin += b.rustplus.lastMinTokens || 0;
						s.callsPerMin += b.rustplus.lastMinCalls || 0;
					}
					return acc;
				}, {}),
			).map((s) => ({ ...s, atCeiling: s.connections >= s.maxConnectionsPerIp })),
			feeds: Object.entries(this.markerFeeds).map(([serverKey, feed]) => ({
				serverKey,
				subscribers: feed.size,
				delegateBotId: feed.delegateId,
				initialized: feed.initialized,
			})),
			fcmConnections: Object.keys(this.fcmConnections).length,
			// Since the Discord split this.discord is the BRIDGE client, which
			// reports its own reachability (there is no discord.js Client in this
			// process to ask isReady()). Shape unchanged, so /admin/runtime and the
			// admin panel render exactly as before.
			discord:
				this.discord && typeof this.discord.status === "function"
					? this.discord.status()
					: { enabled: false, ready: false },
		};
	}

	sendNameUpdate(botId, newName) {
		return this.rest.sendNameUpdate(botId, newName);
	}

	// Persist the !teamtimes toggle (best-effort — same contract as logChat).
	setTeamTimes(botId, enabled) {
		if (this.rest && botId) this.rest.setTeamTimes(botId, enabled);
	}

	// Persist the hibernation clock's last-teammate-online stamp (best-effort;
	// throttled by the caller — see RustPlusBot.persistLastTeamOnline).
	setLastTeamOnline(botId, atMs) {
		if (this.rest && botId) this.rest.setLastTeamOnline(botId, atMs);
	}

	// Persist the per-member last-online map (web team panel "last online X
	// ago") — best-effort, throttled by the caller like the stamp above.
	saveTeamLastOnline(botId, map) {
		if (this.rest && botId) this.rest.saveTeamLastOnline(botId, map);
	}

	// FCM listener control. `desired` "on"/"off" is explicit and idempotent — the
	// backend enforces each user's persisted listener state on every reconnect, so
	// "on" while already listening must NOT flip it off (the old toggle semantics
	// did exactly that; they remain the fallback when `desired` is omitted).
	// Returns the resulting state: true = listening.
	async fcmListen(androidId, securityToken, userId, desired) {
		const existing = this.fcmConnections[userId];
		const running = !!existing;

		if (desired === "on") {
			// "A client object exists" is not "a listener works". Holding a client whose
			// socket is dead used to make every later "on" a no-op — the backend re-pushes
			// the desired state on each reconnect, and that re-push could never heal
			// anything, so a dead listener stayed dead until a relink or a redeploy.
			if (running && existing.rpmLive !== false) return true;
			if (running) {
				log.warn(
					`fcm listener for user ${userId} is present but DISCONNECTED - rebuilding it`,
				);
				this.stopFCMConnection(
					userId,
					"rebuilding a listener whose socket was already dead",
				);
			}
			return this.startFCMConnection(androidId, securityToken, userId);
		}
		if (desired === "off") {
			if (running) {
				this.stopFCMConnection(userId, "switched OFF in the user's settings");
			}
			return false;
		}

		// Legacy toggle.
		if (running) {
			this.stopFCMConnection(userId, "toggled off (legacy toggle call)");
			return false;
		}
		return this.startFCMConnection(androidId, securityToken, userId);
	}

	async startFCMConnection(androidId, securityToken, userId) {
		// Coalesce concurrent starts.
		//
		// fcmListen's "is one already running?" check reads fcmConnections, but
		// this function only wrote to it AFTER awaiting the connect. So two
		// concurrent "on" pushes — the reconnect restore burst racing an off->on
		// flip, which is exactly when both happen — each saw "no listener", each
		// built a client, and the loser was orphaned: never in the map, so never
		// stoppable, but still subscribed to Firebase. Every pairing and raid alarm
		// was then handled twice, permanently, with a leaked socket behind it.
		//
		// Parking the in-flight promise before the first await is what makes the
		// second caller wait for the first instead of duplicating it. Kept in its
		// own map so fcmConnections still holds only real clients — health counts,
		// rpmLive checks and destroy() all read it.
		const inFlight = this.fcmStarting[userId];
		if (inFlight) return inFlight;

		// Identity for "is this start still the current one?" — a stop or a newer
		// start landing mid-connect must not be undone by this one finishing.
		const token = {};
		this.fcmStartTokens[userId] = token;

		const starting = this.fcm
			.startListener(androidId, securityToken, userId)
			.then((client) => {
				if (this.fcmStartTokens[userId] !== token) {
					log.warn(
						`fcm listener for user ${userId} was superseded while connecting - discarding it`,
					);
					this.destroyFcmClient(client);
					return false;
				}
				this.fcmConnections[userId] = client;
				return true;
			})
			.finally(() => {
				if (this.fcmStarting[userId] === starting) {
					delete this.fcmStarting[userId];
				}
			});

		this.fcmStarting[userId] = starting;
		return starting;
	}

	destroyFcmClient(client) {
		try {
			if (client && typeof client.destroy === "function") client.destroy();
		} catch (err) {
			log.warn("destroying fcm client failed:", err.message);
		}
	}

	// `reason` is required in spirit: every FCM teardown should say why, because
	// "the listener stopped" reads identically in the log whether the user turned
	// it off or something broke. These paths are all deliberate, so they log at
	// INFO — the WARN in FCMListener's disconnect handler is reserved for drops
	// nobody asked for. (An intentional destroy never reaches that handler:
	// push-receiver removes the socket's 'close' listener before destroying it.)
	stopFCMConnection(userId, reason = "requested, no reason given") {
		const client = this.fcmConnections[userId];
		log.info(
			`fcm listener STOPPED for user ${userId} after ${connectionUptime(client)} - ` +
				`${reason}. Deliberate, not a fault. Google buffers pairings and alarms ` +
				`for this registration and replays them whenever it next logs in.`,
		);
		// Invalidate any start still in flight, or it would install its client
		// straight after this stop and quietly resurrect the listener.
		delete this.fcmStartTokens[userId];
		this.destroyFcmClient(client);
		delete this.fcmConnections[userId];
	}

	addBotFromFCM(serverIp, serverPort, steam, token, userId) {
		log.info(
			`server pairing -> backend: ${serverIp}:${serverPort} for user ${userId} ` +
				`(creates the bot, or refreshes+restarts an existing one)`,
		);
		// The backend can refuse: a user at the per-user bot cap gets a 409. There
		// is nowhere to tell them — they are in the Companion app and no bot exists
		// to speak through — so say it in the log, which is where an operator will
		// look when someone reports "I paired and nothing happened".
		this.rest
			.addBotFromFCM(serverIp, serverPort, steam, token, userId)
			.then((persisted) => {
				if (!persisted) {
					log.warn(
						`backend did not create a bot for ${serverIp}:${serverPort} (user ${userId}) - ` +
							`at the per-user bot limit, or the backend rejected it`,
					);
				}
			});
	}

	getFCMState(userId) {
		if (this.fcmConnections[userId]) {
			return true;
		}
		return false;
	}

	// A socket that has been down this long is not reconnecting, it is stuck.
	// push-receiver backs off to at most 15s between attempts, so anything past a
	// few minutes means the ladder itself is gone.
	static FCM_STUCK_MS = 5 * 60 * 1000;

	/**
	 * Users whose listener object exists but whose socket has been down too long.
	 *
	 * Pure so the rule is testable without sockets or timers. `getFCMState` says
	 * "listening" for any map entry at all, so this is the only thing that can
	 * tell the difference between a listener and the memory of one.
	 */
	stuckFcmUsers(now = Date.now()) {
		return Object.keys(this.fcmConnections).filter((userId) => {
			const client = this.fcmConnections[userId];
			return !!(
				client &&
				client.rpmLive === false &&
				client.rpmDeadSince &&
				now - client.rpmDeadSince > BotManager.FCM_STUCK_MS &&
				client.rpmCreds
			);
		});
	}

	/**
	 * Rebuild those listeners. The backstop for every way a client can end up
	 * dead-but-present: a dropped retry ladder (fcm/retryGuard.js covers the one
	 * we found), a rejection inside the library we have not seen yet, anything
	 * later. Until this existed the only healer was the backend's
	 * restoreFCMListeners, which runs on a node-bot to backend websocket
	 * reconnect — so on a stable stack a stuck listener stayed stuck until the
	 * next redeploy, while the settings UI said "listening" the whole time.
	 */
	sweepStuckFcmListeners(now = Date.now()) {
		const stuck = this.stuckFcmUsers(now);
		for (const userId of stuck) {
			const { androidId, securityToken } = this.fcmConnections[userId].rpmCreds;
			const downFor = Math.round((now - this.fcmConnections[userId].rpmDeadSince) / 60000);
			log.warn(
				`fcm listener for user ${userId} has had no socket for ${downFor}m - rebuilding it`,
			);
			this.stopFCMConnection(userId, "listener stuck with no socket");
			this.startFCMConnection(androidId, securityToken, userId);
		}
		return stuck.length;
	}

	setDiscordConnection(userId, guildId, channelId) {
		this.discordConnections[userId] = { guildId, channelId };
	}

	getDiscordConnection(userId) {
		return this.discordConnections[userId] || null;
	}

	removeDiscordConnection(userId) {
		delete this.discordConnections[userId];
	}

	// Returns true on success, false if the target bot isn't currently running.
	bindChannelToBot(botId, channelId) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		// One bot per channel: detach whatever bot is currently mirroring here
		// before binding the new one, so getBotByChannel never returns a stale bot.
		const current = this.getBotByChannel(channelId);
		if (current && current.botId !== botId) {
			current.setDiscordChannel("");
		}
		this.rest.bindChannelToBot(botId, channelId);
		bot.setDiscordChannel(channelId);
		return true;
	}

	// Push the live status embed to a bound channel's pinned panel (live status feature).
	updateStatusPanel(channelId, embed) {
		if (this.discord) this.discord.updateStatusPanel(channelId, embed);
	}

	sendMessageToBoundChannels(channelId, message) {
		// No-op when Discord is disabled (no DISCORD_TOKEN, e.g. the test stack).
		if (this.discord) this.discord.sendMessageToBoundChannel(channelId, message);
	}

	// Append one line to the bot's persisted chat transcript (admin panel).
	// Best-effort by contract: the guard covers the setRest-not-yet-called boot
	// window; a dead backend is already absorbed by logChat's tryBool.
	logChat(botId, entry) {
		if (this.rest && botId) this.rest.logChat(botId, entry);
	}

	// Live team roster for the admin panel — a read-through of the team-info
	// poll every bot already runs. No extra Rust+ traffic, nothing enters the
	// chat cycle. null = bot not running or first poll still pending.
	getTeamSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.teamInfo || !bot.teamInfo.members) return null;
		return {
			leaderSteamId: bot.teamInfo.leaderSteamId
				? String(bot.teamInfo.leaderSteamId)
				: null,
			members: bot.teamInfo.members.map((m) => ({
				steamId: String(m.steamId),
				name: m.name,
				isOnline: !!m.isOnline,
				isAlive: !!m.isAlive,
			})),
		};
	}

	// Paired devices for the admin panel's bot detail page — a read-through of
	// the same lazy scan the live dashboard uses (bot.deviceStates + groups
	// cache). The read KICKS the device half of the lazy refresh only, so an
	// admin watching this page pays the device scan (N tokens/min while open)
	// but not the live view's getTime/getInfo cadence. null = bot not running;
	// devices:null = no scan has landed yet (the kick fills it for the next poll).
	getDevicesSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		try {
			bot.maybeRefreshDeviceState();
		} catch (err) {
			/* cache refresh must never break the read */
		}
		return {
			scannedAt: bot.deviceStatesFetchedAt || null,
			devices: deviceRows(bot.deviceStates, bot.deviceGroupsCache),
			groupCount: groupCount(bot.deviceGroupsCache),
		};
	}

	// "Which of these bots has this Steam account in its live team?" — the
	// one-Rustbot-per-team rule and the FCM teammate routing both need this, and
	// both used to ask it ONE BOT AT A TIME over HTTP from the backend's request
	// thread (up to 20 sequential calls per alarm on a busy server — audit
	// 2026-07-27). Answered here from the team poll's in-memory state, so the
	// whole candidate list costs one call and zero Rust+ traffic.
	//
	// Candidate ORDER is preserved: the backend takes the first match as "the
	// team's bot", so the answer must not reshuffle its list. An empty/absent
	// list means "consider every running bot".
	botsWithTeamMember(steamId, botIds) {
		const wanted = String(steamId || "");
		if (!wanted) return [];
		const candidates =
			Array.isArray(botIds) && botIds.length > 0
				? botIds
				: Object.keys(this.runningServers);
		return candidates.filter((botId) => {
			const bot = this.runningServers[botId];
			const members = bot && bot.teamInfo && bot.teamInfo.members;
			if (!members) return false; // down, or no team poll landed yet
			return members.some((m) => String(m.steamId) === wanted);
		});
	}

	// Live-dashboard reads (web "live map" page) — read-throughs of in-memory
	// state, same zero-Rust+-traffic contract as getTeamSnapshot above. The
	// read also KICKS the bot's lazy caches (game time, device scan) — that's
	// the mechanism that scopes their Rust+ cost to "while somebody watches".
	getDashboardSnapshot(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		try {
			bot.maybeRefreshDashboardState();
		} catch (err) {
			/* cache refresh must never break the read */
		}
		return buildDashboardSnapshot(bot, Date.now());
	}

	// One vending machine's sell orders, on demand (map panel click). The
	// snapshot strips sellOrders for payload size; this reads the same
	// in-memory marker — still zero Rust+ traffic. Item/currency ids resolve
	// to display names here so the web stays table-free. null = bot down or
	// the marker id vanished (server restart re-keys entity ids).
	getVendyDetail(botId, markerId) {
		const bot = this.runningServers[botId];
		const markers = bot && bot.feed && bot.feed.latestMarkers;
		if (!markers) return null;
		const m = markers.find(
			(mk) => mk.type === 3 && String(mk.id) === String(markerId),
		);
		if (!m) return null;
		const nameOf = (id) => {
			try {
				return bot.getItemNameById(id);
			} catch (err) {
				return "unknown"; // item table only exists after first connect
			}
		};
		return {
			id: m.id,
			x: m.x,
			y: m.y,
			name: m.name || null,
			outOfStock: !!m.outOfStock,
			sellOrders: (m.sellOrders || []).map((o) => ({
				itemId: o.itemId,
				itemName: nameOf(o.itemId),
				quantity: o.quantity,
				currencyId: o.currencyId,
				currencyName: nameOf(o.currencyId),
				costPerItem: o.costPerItem,
				amountInStock: o.amountInStock,
				itemIsBlueprint: !!o.itemIsBlueprint,
				currencyIsBlueprint: !!o.currencyIsBlueprint,
			})),
		};
	}

	// Web dashboard switch toggle (silent — no team-chat announcement).
	async setDeviceValueFromWeb(botId, deviceId, value) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		return bot.setDeviceValueFromWeb(deviceId, value);
	}

	async setGroupValueFromWeb(botId, groupName, value) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		return bot.setGroupValueFromWeb(groupName, value);
	}

	// Map-group actions (dashboard). All answer null when the bot isn't
	// running — group state lives on the bot instance, so there's nothing to
	// mutate without it. BM lookups inside stay on the bm-gateway path.
	addTrackedGroup(botId, x, y) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return bot.groupTracker.addGroup(x, y);
	}

	deleteTrackedGroup(botId, name) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return { success: bot.groupTracker.deleteGroup(name) };
	}

	async addTrackedGroupMember(botId, name, query) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return bot.groupTracker.addMember(name, query);
	}

	removeTrackedGroupMember(botId, name, bmId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.groupTracker) return null;
		return { success: bot.groupTracker.removeMember(name, bmId) };
	}

	// Flat !track list remove (tracked panel X) — silent, unlike !untrack.
	untrackPlayer(botId, bmId) {
		const bot = this.runningServers[botId];
		if (!bot || !bot.playerTracker) return null;
		return { success: bot.playerTracker.untrackById(bmId) };
	}

	// Web dashboard chat: a "!command" dispatches exactly like Discord input,
	// anything else relays into team chat as "<user>: <text>". Both leave a
	// transcript row (kind "web") like the Discord paths do.
	webChat(botId, sender, message) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		const text = String(message || "").trim();
		if (!text) return false;
		this.logChat(botId, { kind: "web", sender, steamId: null, message: text });
		if (text.startsWith("!")) {
			bot.RustCommandHandler.dispatch(text, sender);
		} else {
			bot.relayChatToGame(sender, text);
		}
		return true;
	}

	// The feed key a bot's server uses (same construction as RustPlusBot and
	// releaseMarkerFeed). A hibernating bot has no `feed` of its own, but the
	// server's feed may still exist for another bot — and its retained geometry
	// is what mapMeta reads.
	feedKeyOf(bot) {
		return `${bot.server}:${bot.port}`;
	}

	// Why can't this bot serve its map right now? Every failure in the live-map
	// path used to surface as the same opaque 404 — "map not available yet" —
	// whether the bot was missing, the game server had answered nothing, the
	// socket was down, the fetch was cooling down, or BattleMetrics had no map
	// for the server. That made "the map isn't loading" undiagnosable without
	// shell access. This is the one place that names them.
	//
	// `blocking` marks states that will NOT clear on their own within a retry or
	// two, so a route can log those and stay quiet about the ordinary warm-up.
	describeMapReadiness(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return { blocking: true, detail: "bot is not running" };
		const connected = !!(
			bot.rustplus &&
			bot.rustplus.websocket &&
			bot.rustplus.isConnected()
		);
		if (!connected) return { blocking: true, detail: "rust+ socket is not connected" };
		// Checked before the serverInfo test below, because it is the REASON that
		// test fails on a rejected pairing — and the old wording ("has not answered
		// getInfo") actively misled: the server answers instantly, with a refusal.
		if (bot.pairingBroken) {
			return {
				blocking: true,
				detail:
					`the game server rejected this bot's rust+ pairing (getInfo -> ${bot.pairing.error}) - ` +
					"the pairing must be re-made in the Rust+ mobile app",
			};
		}
		const info = bot.serverInfo || null;
		if (!info || !info.mapSize || !info.wipeTime) {
			return {
				blocking: true,
				detail:
					"the game server has not answered getInfo (no map size yet) - " +
					"rate limiting, or a restart stampede; the pairing itself is accepted",
			};
		}
		const feed = bot.feed || this.markerFeeds[this.feedKeyOf(bot)] || null;
		if (feed && Date.now() < feed.mapImageCooldownUntil) {
			const secs = Math.ceil((feed.mapImageCooldownUntil - Date.now()) / 1000);
			return { blocking: false, detail: `map fetch is cooling down (${secs}s left)` };
		}
		if (feed && feed.mapImageFetch) {
			return { blocking: false, detail: "map fetch in flight" };
		}
		if (bot.hibernating) {
			return { blocking: false, detail: "bot is hibernating; fetching on demand" };
		}
		return { blocking: false, detail: "map not fetched yet" };
	}

	getMapMeta(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		const feed = bot.feed || this.markerFeeds[this.feedKeyOf(bot)];
		return mapMetaOf(feed, bot.serverInfo);
	}

	// Wipe fingerprint for the map image's ETag — answerable without the image
	// itself, so a browser's If-None-Match revalidation costs zero Rust+ calls.
	// null while serverInfo hasn't landed (rate-limited connect).
	getMapVersion(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return null;
		return mapVersionOf(bot.serverInfo);
	}

	// Map JPEG fetched on demand from the game server (the feed retains only
	// the small geometry fields — see MarkerFeed.retainMapGeometry). Resolves
	// null while the bot/feed is down, the fetch times out, or a cold fetch is
	// cooling down. The wipe fingerprint goes in as the cache key, so viewers
	// after the first are answered without touching the game server at all.
	// A HIBERNATING bot has no feed subscription, but its socket is live and the
	// dashboard is asking — so borrow (or lazily create) the server's feed and
	// hand it this bot as the delegate. Creating a feed does NOT start the 1.5s
	// poll (that begins on subscribe), so this never wakes a sleeping server; it
	// just gives the on-demand fetch its cache/cooldown/timeout, and parks the
	// retained geometry where getMapMeta will find it.
	fetchMapImage(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const feed = bot.feed || this.getMarkerFeed(this.feedKeyOf(bot));
		return feed.fetchMapImage(mapVersionOf(bot.serverInfo), bot);
	}

	// A RustMaps content-CDN overlay PNG (node-spawn heatmap etc.) for the live
	// map. The rustmaps mapid is read off BM's server detail (the tracker owns
	// the resolved bmServerId; the call rides the bm-gateway like every other BM
	// request) once per wipe, then the transparent overlay is a direct CDN GET —
	// see rustmapsOverlay.js. Resolves null when the layer is unknown, the bot is
	// down, serverInfo hasn't landed, or BM has no map for this server.
	getRustmapsLayer(botId, layer) {
		if (!isKnownLayer(layer)) return Promise.resolve(null);
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const wipeVersion = mapVersionOf(bot.serverInfo);
		if (!wipeVersion) return Promise.resolve(null);
		const info = bot.serverInfo || {};
		return this.rustmapsOverlays.getLayer(layer, {
			wipeVersion,
			// Our own world, from getInfo. The BM listing must describe THIS map
			// or no overlay is served — the tracker resolves BM servers by IP,
			// and one IP can host several Rust worlds (see rustmapsOverlay.js).
			expected: { seed: info.seed, size: info.mapSize },
			fetchServerDetail: async () => {
				const tracker = bot.playerTracker;
				if (!tracker) return null;
				if (!tracker.bmServerId) await tracker.resolveServer();
				if (!tracker.bmServerId) return null;
				return tracker.bmGet(`/v1/servers/${tracker.bmServerId}`);
			},
		});
	}

	// The rustmaps.com page for this server's current map, for the dashboard's
	// link-out button. Costs nothing at rustmaps.com: the mapid is read out of
	// BattleMetrics' own payload and cached per wipe (memory, then disk), which
	// is the same resolution the overlays used to ride on. Null = BM has no
	// listing for this server, or its listing describes a different world.
	getRustmapsUrl(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const wipeVersion = mapVersionOf(bot.serverInfo);
		if (!wipeVersion) return Promise.resolve(null);
		const info = bot.serverInfo || {};
		return this.rustmapsOverlays.getMapUrl({
			wipeVersion,
			expected: { seed: info.seed, size: info.mapSize },
			fetchServerDetail: async () => {
				const tracker = bot.playerTracker;
				if (!tracker) return null;
				if (!tracker.bmServerId) await tracker.resolveServer();
				if (!tracker.bmServerId) return null;
				return tracker.bmGet(`/v1/servers/${tracker.bmServerId}`);
			},
		});
	}

	// Water wells + god rocks for the live map, in Rust+ world coordinates.
	// Neither Rust+ getMap nor BattleMetrics carries their POSITIONS (verified
	// 2026-07-30: getMap omits them entirely, BM knows only names and counts), so
	// these come from the key-gated RustMaps v4 API — cached by mapid on disk, one
	// call per map ever. Resolves null with no key configured, which is how dev
	// and any self-hoster run without the feature rather than with an error.
	getRustmapsMonuments(botId) {
		const bot = this.runningServers[botId];
		if (!bot) return Promise.resolve(null);
		const wipeVersion = mapVersionOf(bot.serverInfo);
		if (!wipeVersion) return Promise.resolve(null);
		const info = bot.serverInfo || {};
		return this.rustmapsOverlays.getMonuments({
			wipeVersion,
			expected: { seed: info.seed, size: info.mapSize },
			fetchServerDetail: async () => {
				const tracker = bot.playerTracker;
				if (!tracker) return null;
				if (!tracker.bmServerId) await tracker.resolveServer();
				if (!tracker.bmServerId) return null;
				return tracker.bmGet(`/v1/servers/${tracker.bmServerId}`);
			},
		});
	}

	getBotByChannel(channelId) {
		return (
			Object.values(this.runningServers).find(
				(bot) => bot && bot.discordChannel === channelId,
			) || null
		);
	}

	// Relay a plain (non-command) Discord message into the team chat of the bot
	// bound to that channel. No-op if the channel isn't bound to a running bot.
	// Posting rights in a bound channel are the ONLY gate on this path, and one
	// relayed line costs up to 6 tokens against the game server's per-player
	// bucket: splitForChat yields up to 3 chunks and each sendTeamMessage is 2.
	// Discord's own ceiling of ~5 messages per 5s is therefore ~30 tokens per 5s
	// against a 15-token refill, so one channel member could empty a bucket the
	// bot's 1.5s team poll and marker poll already idle at ~44% of. Worse, the
	// MarkerFeed that bucket feeds is SHARED with every other tenant's bot on
	// that game server, so heli, cargo, oil rig and death detection degrade for
	// people who are not even in that Discord. Each relayed line also writes a
	// chat_logs row.
	//
	// The identical-text suppression in _sendRaw is not a defence: it only
	// catches a repeat of the SAME line inside 5 seconds.
	static DISCORD_BUDGET = { capacity: 8, refillPerMinute: 30 };
	// Long enough for any real message; splitForChat truncates to 3 chunks
	// anyway, so past this the only thing growing is the transcript row.
	static MAX_RELAY_CHARS = 400;
	static DISCORD_THROTTLE_NOTICE_MS = 30_000;

	/**
	 * Spend one unit of a bound channel's traffic budget. Returns false when the
	 * channel has run out, and says so in Discord at most once per 30s — the
	 * notice goes to DISCORD, not in-game, because in-game is the thing being
	 * protected and a chat send there costs 2 more tokens.
	 */
	allowDiscordTraffic(channelId) {
		let bucket = this.discordBudgets[channelId];
		if (!bucket) {
			bucket = new TokenBucket({ ...BotManager.DISCORD_BUDGET });
			this.discordBudgets[channelId] = bucket;
		}
		if (bucket.take()) return true;

		const now = Date.now();
		const lastNotice = this.discordThrottleNoticeAt[channelId] || 0;
		if (now - lastNotice >= BotManager.DISCORD_THROTTLE_NOTICE_MS) {
			this.discordThrottleNoticeAt[channelId] = now;
			log.warn(`discord channel ${channelId} is over its relay budget - dropping traffic`);
			this.sendMessageToBoundChannels(
				channelId,
				"Slow down - too many messages for the game server to accept. Some were not relayed.",
			);
		}
		return false;
	}

	relayDiscordChat(channelId, discordUser, text) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return;
		if (!this.allowDiscordTraffic(channelId)) return;
		const line = String(text == null ? "" : text).slice(0, BotManager.MAX_RELAY_CHARS);
		this.logChat(bot.botId, {
			kind: "discord",
			sender: discordUser,
			steamId: null,
			message: line,
		});
		bot.relayChatToGame(discordUser, line);
	}

	// Run a !command typed in a bound Discord channel against that channel's bot.
	// Responses go to in-game team chat and mirror back to Discord.
	handleDiscordCommand(channelId, commandMessage, sender) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return; // channel isn't bound to a running bot
		// Same budget as the relay: !pop and !time each issue a fresh getInfo /
		// getTime before any dedup applies, so command spam is the same shape of
		// drain as chat spam.
		if (!this.allowDiscordTraffic(channelId)) return;
		this.logChat(bot.botId, {
			kind: "discord",
			sender,
			steamId: null,
			message: commandMessage,
		});
		bot.RustCommandHandler.dispatch(commandMessage, sender);
	}

	// Resolve which running bot an FCM event (alarm / entity pairing) belongs to,
	// by the game server's ip(+port) + the user whose listener caught it. The
	// backend resolves in order: the user's own/shared RUNNING bot, then any
	// RUNNING bot whose live team contains the user's Steam account (a
	// teammate's pairing/alarm belongs to the team's bot even unshared), then a
	// stopped accessible bot. Logs instead of crashing when the bot isn't
	// running — before this, an alarm for a stopped bot threw on
	// `undefined.sendTeamMessage` inside an uncaught promise.
	//
	// The two ways this drops an event used to share one message, which made them
	// indistinguishable in hindsight: "no bot of user X matches" is a DATA problem
	// (no owned/shared/same-team bot holds this ip:port), while "bot isn't
	// running" is a STATE problem the owner fixes by starting it. Both are
	// silent in team chat, so the log is the only place they can be told apart.
	botForFCMEvent(kind, bodyJson, userId) {
		return this.rest
			.getBotIdbyServerIpAndUserId(bodyJson, userId)
			.then((botId) => {
				if (!botId) {
					log.warn(
						`${kind} DROPPED: no bot of user ${userId} matches ${bodyJson.ip}:${bodyJson.port ?? "?"} ` +
							`(missing bot doc, or the doc holds a different ip/port)`,
					);
					return null;
				}
				const bot = this.runningServers[botId];
				if (!bot) {
					log.warn(
						`${kind} DROPPED: bot ${botId} (ip ${bodyJson.ip}, user ${userId}) is not running - ` +
							`start it to receive pairings and alarms`,
					);
					return null;
				}
				log.info(
					`${kind} routed to bot ${botId} (ip ${bodyJson.ip}, user ${userId})`,
				);
				return bot;
			})
			.catch((err) => {
				log.warn(
					`${kind} DROPPED: routing lookup failed for ip ${bodyJson.ip}, user ${userId}:`,
					err.message,
				);
				return null;
			});
	}

	// Smart-alarm push -> team chat. Title + message are the texts set on the alarm
	// in-game, so include both ("Raid Alert: <title>: <message>").
	sendAlarm(title, message, bodyJson, userId) {
		this.botForFCMEvent("alarm", bodyJson, userId).then((bot) => {
			if (!bot) return;
			const text = [title, message].filter(Boolean).join(": ");
			bot.sendTeamMessage("Raid Alert: " + (text || "alarm triggered"));
		});
	}

	// Any smart-entity pairing (switch, alarm, storage monitor) -> confirm in the
	// team chat of the right bot. Alarms/monitors used to get NO feedback at all.
	// stale = a replayed push from before a restart (FCMListener only forwards
	// stale ALARM pairings, for their silent registration).
	handleEntityPairing(bodyJson, userId, stale) {
		this.botForFCMEvent("entity pairing", bodyJson, userId).then((bot) => {
			if (!bot) return;
			bot.onEntityPaired(bodyJson, { stale: !!stale });
		});
	}
}

module.exports = BotManager;
