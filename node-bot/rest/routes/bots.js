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
		const {
			id,
			ip,
			port,
			steam,
			token,
			discordChannelId,
			teamTimesEnabled,
			lastTeamOnlineAt,
		} = req.body;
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
				lastTeamOnlineAt,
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
