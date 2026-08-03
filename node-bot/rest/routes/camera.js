const express = require("express");

// Rust+ camera PoC control surface (see gm/CameraHub.js for what this is and the
// two protocol limits that shape it). Mounted at /camera; the java-backend proxies
// these under /bots/camera/** with the usual owner/shared/admin access check, so
// nothing here does its own authorization.
module.exports = function (botManager) {
	const router = express.Router();

	const hub = () => botManager.cameraHub;

	router.post("/subscribe", async (req, res) => {
		const { botId, cameraId } = req.body || {};
		if (!botId || !cameraId) {
			return res.status(400).json({ error: "botId and cameraId required" });
		}
		try {
			const result = await hub().subscribe(botId, cameraId);
			// A refusal here is nearly always a wrong camera id or a bot that is not
			// running, and both are the user's to fix — so the reason travels rather
			// than being flattened into a 500.
			return res.status(result.ok ? 200 : 409).json(result);
		} catch (err) {
			return res.status(500).json({ error: "couldnt subscribe to camera" });
		}
	});

	router.post("/input", async (req, res) => {
		const { botId, buttons, x, y } = req.body || {};
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			const result = await hub().input(botId, { buttons, x, y });
			return res.status(result.ok ? 200 : 409).json(result);
		} catch (err) {
			return res.status(500).json({ error: "couldnt send camera input" });
		}
	});

	router.post("/unsubscribe", async (req, res) => {
		const { botId } = req.body || {};
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			return res.json(await hub().unsubscribe(botId));
		} catch (err) {
			return res.status(500).json({ error: "couldnt unsubscribe from camera" });
		}
	});

	router.get("/status", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		res.set("Cache-Control", "no-store");
		return res.json(hub().status(botId));
	});

	// The latest reconstructed frame. Deliberately a poll rather than a stream: the
	// PoC is meant to answer "is this worth building", and a plain <img> refresh
	// needs no websocket plumbing through the backend to find that out.
	router.get("/frame", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		// Never cacheable — every read is meant to be the newest frame, and a stored
		// one would freeze the picture (and, on a 404, freeze the error too).
		res.set("Cache-Control", "no-store");
		const result = hub().getFrame(botId);
		if (!result.ok) {
			// 404 with the reason: "no frame yet" is the normal first ~0.5s after
			// subscribing (the decoder needs 11 ray broadcasts before it can draw),
			// not a failure the page should give up on.
			return res.status(404).json({ error: result.error, pending: !!result.pending });
		}
		res.set("Content-Type", "image/png");
		res.set("X-Frame-Seq", String(result.seq));
		return res.send(result.png);
	});

	return router;
};
