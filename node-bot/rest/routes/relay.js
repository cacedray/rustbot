const express = require("express");
const { makeLog } = require("../../util/log.js");

const log = makeLog("rest:relay");

// The relay dead switch's control surface (docs/rustplus-relay.md sections 4
// and 7). Behind the control-key gate like every other route here; the
// backend's admin panel is the only caller:
//
//   GET  /relay/gate    gate snapshot (open, tripped, reason, since, events,
//                       dial budget, per-account socket slots)
//   POST /relay/rearm   after the backend cleared its persisted copy; the ONLY
//                       way back, nothing re-arms on a timer
//   POST /relay/trip    {reason} — trips it immediately (testing, or an
//                       operator who has seen enough)
module.exports = function (botManager) {
	const router = express.Router();

	router.get("/gate", (req, res) => {
		try {
			res.json(botManager.relayGateSnapshot());
		} catch (err) {
			res.status(500).json({ error: "couldnt read relay gate" });
		}
	});

	router.post("/rearm", (req, res) => {
		try {
			res.json(botManager.rearmRelayGate());
		} catch (err) {
			log.error("rearm failed:", err && err.message);
			res.status(500).json({ error: "couldnt rearm relay gate" });
		}
	});

	router.post("/trip", (req, res) => {
		const raw = req.body && req.body.reason;
		// Free text from an operator; it is logged and persisted, so keep it a
		// bounded single line.
		const reason =
			typeof raw === "string" && raw.trim()
				? raw.trim().replace(/\s+/g, " ").slice(0, 200)
				: "manual trip";
		try {
			res.json(botManager.tripRelayGate(reason));
		} catch (err) {
			log.error("trip failed:", err && err.message);
			res.status(500).json({ error: "couldnt trip relay gate" });
		}
	});

	return router;
};
