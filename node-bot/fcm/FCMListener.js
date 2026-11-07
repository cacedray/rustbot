const PushReceiverClient = require("@liamcottle/push-receiver/src/client");
const { makeLog } = require("../util/log.js");
const { classifyPushAge } = require("./stalePush.js");
const {
	installHeartbeatAck,
	describeDisconnect,
	formatUptime,
} = require("./mcsHeartbeat.js");
const { installDestroyGuard } = require("./destroyGuard.js");
const { installRetryGuard } = require("./retryGuard.js");

const log = makeLog("fcm");

// Where a push says its server is, for the log: the relay id (`id`, a GUID)
// and/or ip:port. Pushes from servers on the 2026-11-06 hotfix carry no ip/port
// at all (keys id,name,desc,img,logo,url,playerId,playerToken,type); older
// ones carried both. See docs/rustplus-relay.md section 1.
function serverOfPush(body) {
	const b = body || {};
	const parts = [];
	if (b.id) parts.push(`relay:${b.id}`);
	if (b.ip) parts.push(b.port ? `${b.ip}:${b.port}` : String(b.ip));
	return parts.length ? parts.join(" ") : "unknown";
}

// Answers Google's MCS heartbeat, which is what stops the socket dying every
// ~28 minutes. Must run HERE, at module load: it patches
// Client.prototype._onMessage, and the constructor binds that method as an own
// property, so a client built before this line would never see it.
installHeartbeatAck(PushReceiverClient);

// Makes destroy() stick. Without it a destroy landing while the library is
// awaiting its GCM check-in does nothing at all, and the client we believe we
// killed goes on to build a fresh socket — invisible to every teardown and
// every count, handling each pairing and raid alert a second time forever.
installDestroyGuard(PushReceiverClient);

// Keeps the retry ladder alive when a reconnect's GCM check-in is rejected.
// Ordering matters: this must wrap the destroy-guarded connect, not the other
// way round, so a rejection reaches its catch.
installRetryGuard(PushReceiverClient);

class FCMListener {
	constructor(botmanager) {
		this.botmanager = botmanager;
		this.botmanager.setFCMListener(this);
	}

	// The library reconnects dropped sockets itself, but SILENTLY: 0.0.3 emits
	// 'connect'/'disconnect' and never the 'ON_ERROR' this used to listen for, so
	// that handler was dead code and a listener could sit unreachable for days with
	// nothing in the log but the "listening" line from boot. Every transition is a
	// line now, and `rpmLive` is what the heartbeat reports and what lets an "on"
	// re-push rebuild a dead client instead of seeing an object and calling it fine.
	async startListener(androidId, securityToken, userId) {
		const client = new PushReceiverClient(androidId, securityToken, []);
		client.rpmUserId = userId;
		client.rpmLive = false;
		// When the socket went (or has yet to come) up. BotManager's sweep uses
		// this to tell "reconnecting" from "stuck": push-receiver's retry ladder
		// can be dropped entirely, and the only other healer runs on a backend
		// reconnect, which on a stable stack may not happen for days.
		client.rpmDeadSince = Date.now();
		client.rpmConnects = 0;
		// Kept so a dead client can be rebuilt without a round-trip to the backend.
		client.rpmCreds = { androidId, securityToken };

		client.on("connect", () => {
			client.rpmLive = true;
			client.rpmDeadSince = null;
			client.rpmConnects += 1;
			// Stamped here so every teardown can report how long the socket held,
			// whether it ends by fault, by user action, or by redeploy.
			client.rpmConnectedAt = Date.now();
			// Every login clears the persistent-id list (we pass none), so Google
			// replays whatever it buffered while we were gone. handleFCMEvents
			// drops the replays that are visibly old (stalePush.js), but a replay
			// younger than the pairing window still flows — a duplicate pairing
			// line right after a reconnect is that replay, NOT a second pairing.
			log.info(
				`push connected (user ${userId}, connection #${client.rpmConnects})` +
					(client.rpmConnects > 1 ? " - buffered pushes may replay" : ""),
			);
		});

		// Always a warn, and that is not an oversight: a teardown we ASKED for never
		// reaches this handler. push-receiver's `_destroy()` removes the socket's
		// 'close' listener BEFORE destroying the socket, so an intentional stop —
		// user settings off, a rebuild, or shutdown — emits no 'disconnect' at all.
		// Those paths log their own line in BotManager. So anything arriving here
		// is by definition unplanned, and is worth waking up to.
		client.on("disconnect", () => {
			const uptime = client.rpmConnectedAt
				? Date.now() - client.rpmConnectedAt
				: NaN;
			client.rpmLive = false;
			client.rpmDeadSince = Date.now();
			log.warn(
				`push DISCONNECTED (user ${userId}) after ${formatUptime(uptime)} - ` +
					`${describeDisconnect(client)} - pairings and alarms queue at Google ` +
					`until it reconnects`,
			);
		});

		// The one subscription this listener exists for. The 2026-07-22 logging
		// refactor replaced the handler block instead of adding to it and dropped
		// this line — every push was then delivered, consumed, and discarded with
		// zero log output for two days while the connect/disconnect lines made the
		// listener LOOK healthy.
		client.on("ON_DATA_RECEIVED", (data) => {
			this.handleFCMEvents(data, userId);
		});

		await client.connect();
		log.info(`listening for user ${userId}`);
		return client;
	}

	handleFCMEvents(data, userId) {
		const appDataMap = Object.fromEntries(
			data.appData.map((item) => [item.key, item.value]),
		);
		const channel = appDataMap["gcm.notification.android_channel_id"];
		// Replay detection off the stanza's own send stamp — see stalePush.js.
		// Google replays the buffered tail after EVERY (re)login, so the first
		// push after a restart is usually old news, not a new event.
		const age = classifyPushAge(data && data.sent);

		// EVERY arrival is logged before any routing decision. The 2026-07-22 pairing
		// hunt cost hours precisely because this line didn't exist: "the alarm never
		// arrived" and "the alarm arrived and we dropped it" are the same silence from
		// the outside, and the chat log can only ever show the pairings that worked.
		log.info(
			`push received (user ${userId}) channel=${channel || "none"} ` +
				`title=${JSON.stringify(appDataMap["title"] || "")} ` +
				(age.ageMs == null
					? "sent=unknown"
					: `sent ${Math.round(age.ageMs / 1000)}s ago`),
		);

		switch (channel) {
			case "pairing":
				this.pairingAction(userId, appDataMap, age);
				break;
			case "alarm":
				if (age.alarmStale) {
					// A raid alert this old is a replay of an alarm the team already
					// saw fire (or slept through) — re-announcing it now reads as a
					// NEW raid and sends everyone home for nothing.
					log.info(
						`alarm DROPPED as stale replay (user ${userId}, sent ${Math.round(age.ageMs / 60000)}m ago)`,
					);
					break;
				}
				this.handleAlarmNotification(userId, appDataMap);
				break;
			default:
				log.warn(
					`push IGNORED (user ${userId}): no handler for channel ${channel || "none"}`,
				);
				break;
		}
	}

	// Two shapes arrive on the "pairing" channel and both carry the server's
	// relay id (`id`) and playerId/playerToken (ip/port too, but only from
	// servers that have not taken the 2026-11-06 hotfix), so the ONLY reliable discriminator is
	// entityId: present = a smart entity (switch/alarm/storage monitor) was
	// paired, absent = the server itself was paired. The old title-based switch
	// dropped Smart Alarm pairings silently and — worse — fell through to
	// addBotFromFCM for Storage Monitors, creating a duplicate bot per pairing.
	pairingAction(userId, appDataMap, age) {
		let body;
		try {
			body = JSON.parse(appDataMap["body"]);
		} catch (err) {
			log.warn("pairing body unparsable:", err.message);
			return;
		}

		const stale = !!(age && age.pairingStale);
		const where = serverOfPush(body);
		if (body.entityId) {
			// A stale entity pairing is a replay of one the user did long ago —
			// letting it through would re-arm !add and drop a "Save it" line in
			// team chat after every restart. One exception: a Smart Alarm needs no
			// !add (its alerts carry the in-game title), only REGISTRATION for the
			// wipe/destroyed cleanup — so a stale alarm pairing still flows through
			// and is saved if it somehow isn't yet, just without any chat noise.
			if (stale && Number(body.entityType) !== 2) {
				log.info(
					`entity pairing DROPPED as stale replay (user ${userId}) entityId=${body.entityId} ` +
						`type=${body.entityType ?? "?"} sent ${Math.round(age.ageMs / 60000)}m ago - re-pair in-game if this was real`,
				);
				return;
			}
			log.info(
				`pairing -> ENTITY (user ${userId}) entityId=${body.entityId} ` +
					`type=${body.entityType ?? "?"} name=${JSON.stringify(body.entityName ?? "")} server=${where}` +
					(stale ? " (stale alarm replay - register silently)" : ""),
			);
			this.botmanager.handleEntityPairing(body, userId, stale);
		} else if (stale) {
			// A replayed SERVER pairing adds nothing: the backend already holds
			// this bot (it was created when the pairing was fresh, or the user
			// gave up and will re-pair anyway).
			log.info(
				`server pairing DROPPED as stale replay (user ${userId}) server=${where} ` +
					`sent ${Math.round(age.ageMs / 60000)}m ago`,
			);
		} else {
			// The body keys go in the line on purpose. If Facepunch ever renames or
			// drops entityId, every device pairing silently lands HERE and reads as a
			// server re-pair — the bot restarts, no device message appears, and the
			// only visible difference from a lost push is this list.
			log.info(
				`pairing -> SERVER (user ${userId}) server=${where} playerId=${body.playerId} ` +
					`(no entityId; body keys: ${Object.keys(body).join(",")})`,
			);
			const pairing = serverPairingFromPush(body);
			if (!pairing) {
				// The backend needs at least a relay id or an ip+port to match or
				// create anything; without either it would only answer 400.
				log.warn(
					`server pairing DROPPED (user ${userId}): the push has neither a relay id nor an ip/port`,
				);
				return;
			}
			this.botmanager.addBotFromFCM(
				pairing.ip,
				pairing.port,
				pairing.playerId,
				pairing.playerToken,
				userId,
				{ serverId: pairing.serverId, name: pairing.name },
			);
		}
	}

	handleAlarmNotification(userId, appDataMap) {
		let bodyJson;
		try {
			bodyJson = JSON.parse(appDataMap["body"]);
		} catch (err) {
			log.warn("alarm body unparsable:", err.message);
			return;
		}
		log.info(
			`alarm (user ${userId}) server=${serverOfPush(bodyJson)} ` +
				`title=${JSON.stringify(appDataMap["title"] || "")}`,
		);
		this.botmanager.sendAlarm(
			appDataMap["title"],
			appDataMap["message"],
			bodyJson,
			userId,
		);
	}
}

/**
 * A SERVER pairing push -> what the backend needs (POST /bots/newFromFCM):
 * {serverId, name, ip, port, playerId, playerToken}, or null when the push
 * has neither a relay id nor an ip+port. `serverId` is the push's `id`; ip and
 * port are passed only when present (updated servers send none).
 */
function serverPairingFromPush(body) {
	const b = body || {};
	const serverId = b.id ? String(b.id) : null;
	const ip = b.ip ? String(b.ip) : null;
	const port = b.port != null && b.port !== "" ? String(b.port) : null;
	if (!serverId && !(ip && port)) return null;
	return {
		serverId,
		name: b.name ? String(b.name) : null,
		ip: ip || undefined,
		port: port || undefined,
		playerId: b.playerId,
		playerToken: b.playerToken,
	};
}

module.exports = FCMListener;
module.exports.serverPairingFromPush = serverPairingFromPush;
module.exports.serverOfPush = serverOfPush;
