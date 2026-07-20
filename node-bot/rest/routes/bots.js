const express = require("express");

module.exports = function (botManager) {
	const router = express.Router();

	router.get("/name", (req, res) => {
		const { botId } = req.query;
		if (!botId) {
			return res.status(400).json({ error: "botId required" });
		}

		try {
			// res.send, not res.text — res.text isn't an express method, so this
			// endpoint 500'd on EVERY call and the backend's post-create name fetch
			// never worked (names only arrived via the bot's own updateName push).
			res.send(botManager.getServerName(botId));
		} catch (err) {
			res.status(500).json({ error: "couldnt find servername" });
		}
	});

	router.post("/start", (req, res) => {
		const { id, ip, port, steam, token, discordChannelId, teamTimesEnabled } =
			req.body;
		if (!id || !ip || !port || !steam || !token) {
			return res.status(400).json({ error: "Incomplete Json/Bot data" });
		}
		try {
			botManager.startServer(
				id,
				ip,
				port,
				steam,
				token,
				discordChannelId,
				teamTimesEnabled,
			);
			//TODO: MAKE THIS PROPER: IF A RUSTBOT STARTED AND IS CONNECT RETURN SUCCESS OTHERWISE CALL ERR
			res.json({ success: true });
		} catch (err) {
			res.status(500).json({ error: "couldnt start Server" });
		}
	});

	// Live team roster (admin panel) — read-through of the existing 1/s team
	// poll; body is null while the bot is down or hasn't polled yet.
	router.get("/team", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			res.json(botManager.getTeamSnapshot(botId));
		} catch (err) {
			res.status(500).json({ error: "couldnt read team info" });
		}
	});

	// Live-dashboard snapshot (backend DashboardStreamService polls this every
	// 2s while a web viewer is subscribed) — read-through of in-memory state,
	// no Rust+ traffic. Body is null while the bot is down; null sub-fields
	// while its polls haven't landed yet.
	router.get("/dashboard", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			res.json(botManager.getDashboardSnapshot(botId));
		} catch (err) {
			res.status(500).json({ error: "couldnt read dashboard state" });
		}
	});

	// Map geometry + monuments for the web map renderer — fetched once per
	// page load and re-fetched after a wipe. null while feed.map is pending.
	router.get("/mapMeta", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			res.json(botManager.getMapMeta(botId));
		} catch (err) {
			res.status(500).json({ error: "couldnt read map meta" });
		}
	});

	// The server's map JPEG (~1MB) from the retained getMap response. ETag is
	// the wipe fingerprint, so a page refresh answers 304 instead of shipping
	// the body again; a wipe changes the tag and busts every cache downstream.
	router.get("/mapImage", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			const image = botManager.getMapImage(botId);
			if (!image) {
				return res.status(404).json({ error: "map not available yet" });
			}
			const etag = `"${image.mapVersion}"`;
			res.set("ETag", etag);
			res.set("Cache-Control", "private, max-age=31536000, immutable");
			if (req.headers["if-none-match"] === etag) {
				return res.status(304).end();
			}
			res.type("image/jpeg").send(image.jpg);
		} catch (err) {
			res.status(500).json({ error: "couldnt read map image" });
		}
	});

	// Web dashboard switch toggle — silent setEntityValue, no chat line.
	router.post("/toggleDevice", async (req, res) => {
		const { botId, entityId, value } = req.body || {};
		if (!botId || !entityId) {
			return res.status(400).json({ error: "botId and entityId required" });
		}
		try {
			const ok = await botManager.setDeviceValueFromWeb(botId, entityId, !!value);
			res.json({ success: ok });
		} catch (err) {
			res.status(500).json({ error: "couldnt toggle device" });
		}
	});

	// Web dashboard chat: "!commands" dispatch like Discord input, plain text
	// relays into team chat as "<sender>: <text>".
	router.post("/webChat", (req, res) => {
		const { botId, sender, message } = req.body || {};
		if (!botId || !message) {
			return res.status(400).json({ error: "botId and message required" });
		}
		try {
			const ok = botManager.webChat(botId, sender || "web", message);
			res.json({ success: ok });
		} catch (err) {
			res.status(500).json({ error: "couldnt send chat" });
		}
	});

	router.get("/running", (req, res) => {
		try {
			res.json(botManager.getStatus());
		} catch (err) {
			res.status(500).json({ error: "Error getting running servers" });
		}
	});

	router.post("/stop", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "Missing botId" });
		try {
			botManager.stopServer(botId);
			res.json({ success: true });
		} catch (err) {
			res.status(500).json({ error: "couldnt stop Server" });
		}
	});

	return router;
};
