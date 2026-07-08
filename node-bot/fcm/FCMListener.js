const PushReceiverClient = require("@liamcottle/push-receiver/src/client");
const { makeLog } = require("../util/log.js");

const log = makeLog("fcm");

class FCMListener {
	constructor(botmanager) {
		this.botmanager = botmanager;
		this.botmanager.setFCMListener(this);
	}

	async startListener(androidId, securityToken, userId) {
		const client = new PushReceiverClient(androidId, securityToken, []);

		client.on("ON_DATA_RECEIVED", (data) => {
			this.handleFCMEvents(data, userId);
		});

		client.on("ON_ERROR", (err) => {
			log.warn(`push connection error (user ${userId}):`, err && err.message);
		});

		await client.connect();
		log.info(`listening for user ${userId}`);
		return client;
	}

	handleFCMEvents(data, userId) {
		const appDataMap = Object.fromEntries(
			data.appData.map((item) => [item.key, item.value]),
		);

		switch (appDataMap["gcm.notification.android_channel_id"]) {
			case "pairing":
				this.pairingAction(userId, appDataMap);
				break;
			case "alarm":
				this.handleAlarmNotification(userId, appDataMap);
				break;
			default:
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

		if (body.entityId) {
			this.botmanager.handleEntityPairing(body, userId);
		} else {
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
		this.botmanager.sendAlarm(
			appDataMap["title"],
			appDataMap["message"],
			bodyJson,
			userId,
		);
	}
}

module.exports = FCMListener;
