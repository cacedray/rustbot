const PushReceiverClient = require("@liamcottle/push-receiver/src/client");
const { makeLog } = require("../util/log.js");

const log = makeLog("fcm");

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
		client.rpmConnects = 0;
		// Kept so a dead client can be rebuilt without a round-trip to the backend.
		client.rpmCreds = { androidId, securityToken };

		client.on("connect", () => {
			client.rpmLive = true;
			client.rpmConnects += 1;
			// Every login clears the persistent-id list (we pass none), so Google
			// replays whatever it buffered while we were gone. Duplicate pairing
			// lines in team chat right after a reconnect are that replay, NOT a
			// second pairing — worth saying in the log so nobody chases it again.
			log.info(
				`push connected (user ${userId}, connection #${client.rpmConnects})` +
					(client.rpmConnects > 1 ? " - buffered pushes may replay" : ""),
			);
		});

		client.on("disconnect", () => {
			client.rpmLive = false;
			log.warn(
				`push DISCONNECTED (user ${userId}) - pairings and alarms queue at Google until it reconnects`,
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

		// EVERY arrival is logged before any routing decision. The 2026-07-22 pairing
		// hunt cost hours precisely because this line didn't exist: "the alarm never
		// arrived" and "the alarm arrived and we dropped it" are the same silence from
		// the outside, and the chat log can only ever show the pairings that worked.
		log.info(
			`push received (user ${userId}) channel=${channel || "none"} ` +
				`title=${JSON.stringify(appDataMap["title"] || "")}`,
		);

		switch (channel) {
			case "pairing":
				this.pairingAction(userId, appDataMap);
				break;
			case "alarm":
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
	// ip/port/playerId/playerToken, so the ONLY reliable discriminator is
	// entityId: present = a smart entity (switch/alarm/storage monitor) was
	// paired, absent = the server itself was paired. The old title-based switch
	// dropped Smart Alarm pairings silently and — worse — fell through to
	// addBotFromFCM for Storage Monitors, creating a duplicate bot per pairing.
	pairingAction(userId, appDataMap) {
		let body;
		try {
			body = JSON.parse(appDataMap["body"]);
		} catch (err) {
			log.warn("pairing body unparsable:", err.message);
			return;
		}

		const where = `${body.ip}:${body.port}`;
		if (body.entityId) {
			log.info(
				`pairing -> ENTITY (user ${userId}) entityId=${body.entityId} ` +
					`type=${body.entityType ?? "?"} name=${JSON.stringify(body.entityName ?? "")} server=${where}`,
			);
			this.botmanager.handleEntityPairing(body, userId);
		} else {
			// The body keys go in the line on purpose. If Facepunch ever renames or
			// drops entityId, every device pairing silently lands HERE and reads as a
			// server re-pair — the bot restarts, no device message appears, and the
			// only visible difference from a lost push is this list.
			log.info(
				`pairing -> SERVER (user ${userId}) server=${where} playerId=${body.playerId} ` +
					`(no entityId; body keys: ${Object.keys(body).join(",")})`,
			);
			this.botmanager.addBotFromFCM(
				body.ip,
				body.port,
				body.playerId,
				body.playerToken,
				userId,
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
			`alarm (user ${userId}) server=${bodyJson.ip}:${bodyJson.port} ` +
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

module.exports = FCMListener;
