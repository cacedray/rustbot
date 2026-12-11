const express = require("express");
const { makeLog } = require("../../util/log.js");

const log = makeLog("rest:camera");

// The camera page's control surface (docs/camera.md 4.1). Behind the
// control-key gate like every other route here; the backend is the only
// caller and has already decided the user may open this bot's dashboard.
//
//   POST /camera/ticket  {botId, user, serverId, steam, token, name, authToken}
//                        -> {ticket, expiresInMs}: single use, 60s, bound to
//                        the bot, the user and this dial identity
//   GET  /camera/stats   sessions, viewers, store size per bot
//
// The backend turns any failure here into a 502, so error bodies stay short.
// The websocket itself (/camera/stream) is an upgrade on the same HTTP
// server, handled in RestHandler.

const optString = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function parseTicketBody(body) {
	const b = body && typeof body === "object" ? body : {};
	const botId = optString(b.botId);
	const user = optString(b.user);
	if (!botId || !user || botId.length > 64 || user.length > 100) return null;
	return {
		botId,
		user,
		identity: {
			// null for a legacy bot without a relay id: the ticket is still
			// issued (the stored map can be viewed), a connect answers repair_needed.
			serverId: optString(b.serverId),
			steam: b.steam == null ? null : String(b.steam),
			token: b.token == null ? null : String(b.token),
			name: optString(b.name),
			authToken: optString(b.authToken),
		},
	};
}

module.exports = function (botManager) {
	const router = express.Router();

	router.post("/ticket", (req, res) => {
		const parsed = parseTicketBody(req.body);
		if (!parsed) return res.status(400).json({ error: "botId and user required" });
		try {
			res.json(botManager.camera.issueTicket(parsed));
		} catch (err) {
			log.error("ticket failed:", err && err.message);
			res.status(500).json({ error: "ticket failed" });
		}
	});

	router.get("/stats", (req, res) => {
		try {
			res.json(botManager.camera.stats());
		} catch (err) {
			res.status(500).json({ error: "stats failed" });
		}
	});

	return router;
};
module.exports.parseTicketBody = parseTicketBody;
