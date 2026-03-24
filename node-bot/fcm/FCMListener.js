const PushReceiverClient = require("@liamcottle/push-receiver/src/client");

class FCMListener {
	constructor(botmanager) {
		this.botmanager = botmanager;
		this.botmanager.setFCMListener(this);
	}

	async startListener(androidId, securityToken, userId) {
		const client = new PushReceiverClient(androidId, securityToken, []);

		client.on("ON_DATA_RECEIVED", (data) => {
			const timestamp = new Date().toLocaleString();
			console.log("\x1b[32m%s\x1b[0m", `[${timestamp}] Notification Received`);
			console.log(data);
			//this.autoPairServer(data, userId);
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
				this.autoPairServer(data, userId, appDataMap);
				break;
			case "alarm":
				this.handleAlarmNotification(data, userId, appDataMap);
				break;
			default:
				break;
		}
	}

	autoPairServer(data, userId, appDataMap) {
		if (appDataMap["title"] === "Smart Alarm") {
			return;
		} else if (appDataMap["title"] === "Smart Switch") {
			const bodyJson = JSON.parse(appDataMap["body"]);
			this.botmanager.sendSwitchInfo(bodyJson, userId);
		} else {
			const body = JSON.parse(appDataMap["body"]);
			const serverIp = body.ip;
			const serverPort = body.port;
			const steam = body.playerId;
			const token = body.playerToken;
			this.botmanager.addBotFromFCM(serverIp, serverPort, steam, token, userId);
		}
	}

	handleAlarmNotification(data, userId, appDataMap) {
		const bodyJson = JSON.parse(appDataMap["body"]);

		this.botmanager.sendAlarm(appDataMap["message"], bodyJson, userId);
	}
}

module.exports = FCMListener;
