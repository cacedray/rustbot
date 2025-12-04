const PushReceiverClient = require("@liamcottle/push-receiver/src/client");

class FCMListener {

    constructor(botmanager) {
        this.botmanager = botmanager
        this.botmanager.setFCMListener(this)
    }

    async startListener(androidId, securityToken, userId) {
        const client = new PushReceiverClient(androidId, securityToken, []);

        client.on("ON_DATA_RECEIVED", (data) => {
            const timestamp = new Date().toLocaleString();
            console.log('\x1b[32m%s\x1b[0m', `[${timestamp}] Notification Received`);
            console.log(data);
            this.autoPairServer(data, userId);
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

    autoPairServer(data, userId) {
        const appDataMap = Object.fromEntries(
            data.appData.map(item => [item.key, item.value])
        );

        if (appDataMap["gcm.notification.android_channel_id"] === "pairing") {
            console.log("Auto pairing Rust server from FCM message...");
            const body = JSON.parse(appDataMap["body"])
            const serverIp = body.ip;
            const serverPort = body.port;
            const steam = body.playerId;
            const token = body.playerToken;
            this.botmanager.addBotFromFCM(serverIp, serverPort, steam, token, userId);
        }
    }


}

module.exports = FCMListener;