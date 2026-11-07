// The server-info probe, and the "this game server refuses our pairing" latch
// built on top of it.
//
// Mixed into RustPlusBot.prototype. Rust+ has NO login step: a dead playerToken
// leaves the websocket connected and cheerful while every single request comes
// back `{"error":"not_found"}`. So `connected` proves nothing, and this probe is
// the only thing that can tell a healthy bot from one the server is refusing.
// The classification itself is pure and lives in rustplus/pairingState.js; what
// is here is the retry schedule, the latch, and what a latched bot stops doing.
//
// Why it matters that the user is TOLD: re-pairing in the Rust+ mobile app is
// the only fix, and it is not something they will guess from a bot that looks
// online and answers nothing.

const { classifyInfoResponse, stepPairing, describePairing } = require("./pairingState.js");
const { wipeStateFromInfo } = require("./wipeDetect.js");
const { serverKeyOf } = require("./relayRoute.js");

const SERVER_INFO_RETRY_MS = 15000;
const SERVER_INFO_MAX_ATTEMPTS = 8;
const SERVER_INFO_SLOW_RETRY_MS = 5 * 60 * 1000;
const PAIRING_PROBE_MS = 3000;
const PAIRING_REPROBE_MS = 30 * 60 * 1000;
// How long the reprobe gives a self-initiated dial before asking getInfo.
const PAIRING_DIAL_WAIT_MS = 15000;

module.exports = {
	// Every grid ref this bot ever prints is computed from serverInfo.mapSize, so
	// failing to get it is not a cosmetic loss. getInfo comes back empty when the
	// server is throttling us — exactly what happens when a batch of bots redials
	// one server after its nightly restart — and this used to be a single shot,
	// leaving that bot with no map size until the next reconnect hours later.
	// After the fast attempts, keep asking — slowly — instead of giving up for the
	// life of the connection. serverInfo is load-bearing far beyond grid refs: no
	// mapSize means mapVersionOf() is null, which means the live dashboard's map
	// and every overlay 404 FOREVER (observed 2026-07-30 on a server that answered
	// nothing for its first two minutes). Whatever suppressed getInfo — a restart
	// stampede, throttling, a rival session — clears eventually, and one request
	// per 5 min is nothing next to a permanently crippled bot.

	// A getInfo that came back REJECTED but hasn't latched yet: re-probe fast, so
	// the second sample lands in seconds instead of holding a doomed bot at full
	// polling for the 15s transient clock.
	// Once latched, the ONLY thing that can bring the bot back is new credentials
	// (a re-pair restarts it outright) or the server changing its mind. One token
	// every half hour keeps the door open without polling a wall.

	setServerInfo(attempt = 0, chain) {
		// ONE live retry chain at a time. Every (re)connect's startUp() arms a
		// fresh chain, and the superseded chains' timers used to keep firing
		// alongside it — measured 2026-08-14 against a server that kills the
		// socket every ~95s: ~10 stacked chains hammering getInfo at ~39/min.
		// A stale chain bails at its next tick; retries carry their chain id.
		if (chain === undefined) {
			this.serverInfoChain = (this.serverInfoChain || 0) + 1;
			chain = this.serverInfoChain;
		} else if (chain !== this.serverInfoChain) {
			return;
		}
		this.rustplus.getInfo((res) => {
			if (this.stopped || chain !== this.serverInfoChain) return;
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
				// through here would stack a second chain on top of it. One good
				// answer starts the recovery streak (pairingState) — fetch the
				// confirming sample in seconds, not at the next half-hour tick.
				if (verdict === "ok") {
					this.later(() => this.setServerInfo(0, chain), PAIRING_PROBE_MS);
				}
				return;
			}
			if (verdict === "rejected") {
				// Refused but not latched yet. Nothing below applies (there is no
				// info to read), so just get the confirming sample.
				this.later(() => this.setServerInfo(0, chain), PAIRING_PROBE_MS);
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
				if (attempt >= SERVER_INFO_MAX_ATTEMPTS) {
					this.log.info("getInfo recovered - map size known again");
				}
				return;
			}

			const slow = attempt + 1 >= SERVER_INFO_MAX_ATTEMPTS;
			// Log the transition ONCE, not on every slow retry.
			if (attempt + 1 === SERVER_INFO_MAX_ATTEMPTS) {
				this.log.warn(
					`getInfo returned no map size after ${SERVER_INFO_MAX_ATTEMPTS} attempts - ` +
						"grid refs read 'unknown' and the dashboard map is unavailable; " +
						"retrying every 5 min until the server answers",
				);
			}
			this.later(
				() => this.setServerInfo(attempt + 1, chain),
				slow
					? SERVER_INFO_SLOW_RETRY_MS
					: SERVER_INFO_RETRY_MS,
			);
		});
	},

	get pairingBroken() {
		return !!(this.pairing && this.pairing.broken);
	},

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
		// pairing_rejected is one of the connection states (connState.js); a
		// latch or a recovery is a transition and gets its line there.
		if (event && typeof this.refreshConnState === "function") this.refreshConnState();
		return event;
	},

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
		const mins = Math.round(PAIRING_REPROBE_MS / 60000);
		this.log.error(
			`rust+ pairing REJECTED by ${this.endpointLabel ? this.endpointLabel() : `${this.server}:${this.port}`} ` +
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
	},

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
			if (connected) {
				this.setServerInfo();
				return;
			}
			// keepConAlive deliberately leaves a latched bot's socket down (a
			// server that refuses the pairing may also kill the socket on a
			// short clock — Rustopia, every ~95s — and the backoff redial loop
			// wrote a chat-row pair per cycle). So the probe dials for itself
			// and asks once the handshake has had time to land.
			this.cleanupRustplusInstance();
			this.initConnection();
			this.later(() => {
				if (this.stopped || !this.pairingBroken) return;
				const up = !!(
					this.rustplus &&
					this.rustplus.websocket &&
					this.rustplus.isConnected()
				);
				if (up) this.setServerInfo();
			}, PAIRING_DIAL_WAIT_MS);
		}, PAIRING_REPROBE_MS);
	},

	// Everything this bot would otherwise keep spending on a server that refuses
	// every request. Mirrors enterHibernation's releases so there is one shape to
	// reason about, and clears the per-bot intervals on top.
	stopPollingForPairingFailure() {
		if (this.feed) {
			this.botManager.releaseMapFeed(this);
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
	},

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
		if (!this.feed && this.botManager && this.botManager.getMapFeed) {
			this.feed = this.botManager.getMapFeed(serverKeyOf(this));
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
	},

	// Right after a container start the backend re-pushes bots BEFORE our own
	// backend login has finished, so the first name push can fail soft — retry a
	// few times instead of leaving the dashboard name stale until the next boot.
};
