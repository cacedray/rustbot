const PushReceiverClient = require("@liamcottle/push-receiver/src/client");

class FCMListener {
	constructor(botmanager) {
		this.botmanager = botmanager;
		this.botmanager.setFCMListener(this);
	}

	async startListener(androidId, securityToken, userId) {
		const client = new PushReceiverClient(androidId, securityToken, []);

		client.on("ON_DATA_RECEIVED", (data) => {
			this.handeFCMEvents(data, userId);
		});

		client.on("ON_CONNECTED", () => {
			//console.log("Connected to FCM successfully!");
		});

		client.on("ON_ERROR", (err) => {
			//console.error("FCM error:", err);
		});

		await client.connect();
		return client;
	}

	handeFCMEvents(data, userId) {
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

	pairingAction(userId, appDataMap) {
		if (appDataMap["title"] === "Smart Alarm") {
			return;
		} else if (appDataMap["title"] === "Smart Switch") {
			const bodyJson = JSON.parse(appDataMap["body"]);
			this.botmanager.sendSwitchInfo(bodyJson, userId);
		} else {
			const body = JSON.parse(appDataMap["body"]);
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
		const bodyJson = JSON.parse(appDataMap["body"]);
		this.botmanager.sendAlarm(appDataMap["message"], bodyJson, userId);
	}
}

module.exports = FCMListener;
