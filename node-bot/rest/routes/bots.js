const express = require("express");
const { makeLog } = require("../../util/log.js");

const log = makeLog("maproute");

// Map/overlay images are the ONLY cacheable answers here. Everything else —
// every 404 and 500 — must be `no-store`.
//
// This is not tidiness. A 404 IS cacheable when it carries explicit freshness
// (RFC 7234), and these handlers used to set Cache-Control + ETag BEFORE the
// failure branches, so a transient miss ("map not fetched yet") was stored by
// the browser and served back to the client's own retry loop. The retry could
// not do anything but re-read its own cached failure, so the map stayed broken
// long after the cause cleared — for a full YEAR while the header still said
// `max-age=31536000, immutable`. Found 2026-07-30 while chasing "the map just
// wasn't loading at all".
function cacheable(res, etag) {
	res.set("ETag", etag);
	// Short + revalidating rather than `immutable`: the map version is already
	// in the URL, so this only covers same-map re-checks, and an If-None-Match
	// answer never touches the game server.
	res.set("Cache-Control", "private, max-age=60");
	return res;
}

// Blocking reasons are worth a log line, but the caller is a 5s retry loop, so
// the SAME reason for the SAME bot must not write one every time. A stopped bot
// with one dashboard tab open produced ~24 warn lines a minute here (and as many
// again in the backend) for as long as the tab stayed open. Keyed by bot+reason
// so a CHANGE of reason still reports immediately — that transition is the
// interesting part.
const LOG_REPEAT_MS = 60000;
const lastLogged = new Map(); // `${botId}|${detail}` -> ts

function shouldLogReadiness(botId, detail, now) {
	const key = `${botId}|${detail}`;
	if (now - (lastLogged.get(key) || 0) < LOG_REPEAT_MS) return false;
	lastLogged.set(key, now);
	// A bot's reason set is tiny and bounded, but bot ids are not: prune whole
	// stale entries so a long-lived process with churning bots can't grow this
	// without limit.
	if (lastLogged.size > 500) {
		for (const [k, ts] of lastLogged) {
			if (now - ts >= LOG_REPEAT_MS) lastLogged.delete(k);
		}
	}
	return true;
}

// A failure the client must be free to retry immediately. Also carries WHY, so
// "the map is not loading" is answerable without shell access to the box.
function failNoStore(res, status, error, botManager, botId) {
	res.set("Cache-Control", "no-store");
	res.removeHeader("ETag");
	let reason;
	if (botManager && botId) {
		try {
			reason = botManager.describeMapReadiness(botId);
		} catch {
			reason = undefined;
		}
		if (status >= 500 || (reason && reason.blocking)) {
			const detail = reason ? reason.detail : "no detail";
			if (shouldLogReadiness(botId, detail, Date.now())) {
				log.warn(`${error} for bot ${botId}: ${detail}`);
			}
		}
	}
	return res.status(status).json(reason ? { error, reason: reason.detail } : { error });
}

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
			teamLastOnline,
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
				teamLastOnline,
				// Why the backend is starting this bot: ?origin=ui|fcm|restore.
				// Absent (older backend) logs as "unknown" rather than guessing.
				req.query.origin,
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

	// Paired devices (admin panel bot detail) — read-through of the lazy device
	// scan; the read kicks a refresh so the panel fills within one scan cycle.
	// null body while the bot is down; devices:null while no scan has landed.
	router.get("/devices", (req, res) => {
		const { botId } = req.query;
		if (!botId) return res.status(400).json({ error: "botId required" });
		try {
			res.json(botManager.getDevicesSnapshot(botId));
		} catch (err) {
			res.status(500).json({ error: "couldnt read device state" });
		}
	});

	// Batched team-membership question for the backend's one-Rustbot-per-team
	// rule and its FCM teammate routing: "which of these bot ids has this
	// steamId in its live team?", answered in ONE call instead of a blocking
	// /bots/team fetch per candidate. Pure read of the 1.5s team poll's state —
	// no Rust+ traffic. POST rather than GET so a 20-bot candidate list can't
	// run into a URL length limit.
	router.post("/teamMatch", (req, res) => {
		const { steamId, botIds } = req.body || {};
		if (!steamId) return res.status(400).json({ error: "steamId required" });
		try {
			res.json({ matches: botManager.botsWithTeamMember(steamId, botIds) });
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

	// The server's map JPEG (~1MB), fetched from the game server on demand —
	// the feed no longer retains the image bytes. ETag is the wipe fingerprint
	// and is answerable WITHOUT the image, so the 304 revalidation path (every
	// page refresh after the first) costs zero Rust+ calls; only a cold cache
	// pays the getMap. A wipe changes the tag and busts every cache downstream.
	//
	// These images are deliberately NOT `immutable` any more. `immutable` tells
	// the browser never to revalidate, so anything cached during a bug stayed
	// pinned for a YEAR and no server-side fix could reach the client — observed
	// 2026-07-30, when one server kept drawing a wrong node overlay purely from
	// disk cache long after the cause was fixed. Callers also carry the map
	// version in the URL, so a new map is a new resource; this short max-age
	// only covers same-map re-checks, and they cost nothing (the If-None-Match
	// answer never touches the game server).
	router.get("/mapImage", async (req, res) => {
		const { botId } = req.query;
		if (!botId) return failNoStore(res, 400, "botId required");
		try {
			const version = botManager.getMapVersion(botId);
			if (!version) {
				return failNoStore(res, 404, "map not available yet", botManager, botId);
			}
			const etag = `"${version}"`;
			if (req.headers["if-none-match"] === etag) {
				return cacheable(res, etag).status(304).end();
			}
			const jpg = await botManager.fetchMapImage(botId);
			if (!jpg) {
				return failNoStore(res, 404, "map not available yet", botManager, botId);
			}
			cacheable(res, etag).type("image/jpeg").send(jpg);
		} catch (err) {
			failNoStore(res, 500, "couldnt read map image", botManager, botId);
		}
	});

	// A RustMaps content-CDN overlay (node-spawn heatmap etc.) for the live map.
	// Resolved from the server's rustmaps id — one BM call per wipe (bm-gateway),
	// then a direct CDN GET, both cached by that id so nothing is re-fetched
	// within a wipe. ETag is the layer + wipe fingerprint, so the 304 path costs
	// nothing and a wipe busts it. 404 = not resolvable (BM has no map for this
	// server, gateway blocked, or serverInfo not landed).
	router.get("/rustmapsLayer", async (req, res) => {
		const { botId, layer } = req.query;
		if (!botId || !layer) {
			return res.status(400).json({ error: "botId and layer required" });
		}
		try {
			const version = botManager.getMapVersion(botId);
			const etag = version ? `"${layer}:${version}"` : null;
			if (etag && req.headers["if-none-match"] === etag) {
				return cacheable(res, etag).status(304).end();
			}
			const png = await botManager.getRustmapsLayer(botId, String(layer));
			if (!png) {
				return failNoStore(res, 404, "overlay not available", botManager, botId);
			}
			if (etag) cacheable(res, etag);
			res.type("image/png").send(png);
		} catch (err) {
			failNoStore(res, 500, "couldnt read overlay", botManager, botId);
		}
	});

	// Water wells + god rocks for the live map (RustMaps v4 API, cached by mapid
	// on disk). JSON rather than an image, but the same caching contract as the
	// overlay: ETag is the wipe fingerprint, so a page refresh costs nothing and a
	// wipe busts it. 404 = no API key configured, ref not resolvable, or the API
	// refused us — all of which the client renders as "no extra markers".
	router.get("/rustmapsMonuments", async (req, res) => {
		const { botId } = req.query;
		if (!botId) return failNoStore(res, 400, "botId required");
		try {
			const version = botManager.getMapVersion(botId);
			const etag = version ? `"monuments:${version}"` : null;
			if (etag && req.headers["if-none-match"] === etag) {
				return cacheable(res, etag).status(304).end();
			}
			const monuments = await botManager.getRustmapsMonuments(botId);
			if (!monuments) {
				return failNoStore(res, 404, "map features not available", botManager, botId);
			}
			if (etag) cacheable(res, etag);
			res.json(monuments);
		} catch (err) {
			failNoStore(res, 500, "couldnt read map features", botManager, botId);
		}
	});

	// The rustmaps.com link for this server's current map (the dashboard's
	// link-out button). Same caching contract as the two above — ETag is the wipe
	// fingerprint, so a page refresh costs nothing and a wipe busts it — but this
	// one makes no request to rustmaps.com at all: the mapid comes out of the BM
	// payload. 404 = BM has no listing for this server, or its listing describes a
	// different world on the same IP, which the client renders as "no button".
	router.get("/rustmapsUrl", async (req, res) => {
		const { botId } = req.query;
		if (!botId) return failNoStore(res, 400, "botId required");
		try {
			const version = botManager.getMapVersion(botId);
			const etag = version ? `"rustmapsurl:${version}"` : null;
			if (etag && req.headers["if-none-match"] === etag) {
				return cacheable(res, etag).status(304).end();
			}
			const url = await botManager.getRustmapsUrl(botId);
			if (!url) {
				return failNoStore(res, 404, "rustmaps link not available", botManager, botId);
			}
			if (etag) cacheable(res, etag);
			res.json({ url });
		} catch (err) {
			failNoStore(res, 500, "couldnt resolve the rustmaps link", botManager, botId);
		}
	});

	// One vendy's sell orders for the map panel — on-demand read of the marker
	// the feed already holds (sellOrders stay out of the 2s snapshot). 404 =
	// unknown marker id, a real answer: server restarts re-key entity ids.
	router.get("/vendyDetail", (req, res) => {
		const { botId, markerId } = req.query;
		if (!botId || !markerId) {
			return res.status(400).json({ error: "botId and markerId required" });
		}
		try {
			const detail = botManager.getVendyDetail(botId, markerId);
			if (!detail) {
				return res.status(404).json({ error: "vendy not found" });
			}
			res.json(detail);
		} catch (err) {
			res.status(500).json({ error: "couldnt read vendy detail" });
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

	// Web dashboard DEVICE-group toggle (!newgroup/!gadd groups) — silent, and
	// an explicit target state rather than a flip (see classifyGroupSet).
	router.post("/toggleGroup", async (req, res) => {
		const { botId, groupName, value } = req.body || {};
		if (!botId || !groupName) {
			return res.status(400).json({ error: "botId and groupName required" });
		}
		try {
			const ok = await botManager.setGroupValueFromWeb(botId, groupName, !!value);
			res.json({ success: ok });
		} catch (err) {
			res.status(500).json({ error: "couldnt toggle group" });
		}
	});

	// Map-group actions (dashboard). 404 = bot not running (group state lives
	// on the bot instance). Answers pass through to the web verbatim.
	router.post("/addGroup", (req, res) => {
		const { botId, x, y } = req.body || {};
		if (!botId || x == null || y == null) {
			return res.status(400).json({ error: "botId, x and y required" });
		}
		try {
			const result = botManager.addTrackedGroup(botId, x, y);
			if (!result) return res.status(404).json({ error: "bot not running" });
			if (result.error) return res.status(400).json(result);
			res.json({ success: true, name: result.name });
		} catch (err) {
			res.status(500).json({ error: "couldnt add group" });
		}
	});

	router.post("/deleteGroup", (req, res) => {
		const { botId, name } = req.body || {};
		if (!botId || !name) {
			return res.status(400).json({ error: "botId and name required" });
		}
		try {
			const result = botManager.deleteTrackedGroup(botId, name);
			if (!result) return res.status(404).json({ error: "bot not running" });
			res.json(result);
		} catch (err) {
			res.status(500).json({ error: "couldnt delete group" });
		}
	});

	router.post("/addGroupMember", async (req, res) => {
		const { botId, name, query } = req.body || {};
		if (!botId || !name || !query) {
			return res.status(400).json({ error: "botId, name and query required" });
		}
		try {
			const result = await botManager.addTrackedGroupMember(botId, name, query);
			if (!result) return res.status(404).json({ error: "bot not running" });
			res.json(result);
		} catch (err) {
			res.status(500).json({ error: "couldnt add group member" });
		}
	});

	// Remove a flat !track'd player (tracked panel X). Same 404 contract as
	// the group actions: tracker state lives on the running bot instance.
	router.post("/untrackPlayer", (req, res) => {
		const { botId, bmId } = req.body || {};
		if (!botId || !bmId) {
			return res.status(400).json({ error: "botId and bmId required" });
		}
		try {
			const result = botManager.untrackPlayer(botId, bmId);
			if (!result) return res.status(404).json({ error: "bot not running" });
			res.json(result);
		} catch (err) {
			res.status(500).json({ error: "couldnt untrack player" });
		}
	});

	router.post("/removeGroupMember", (req, res) => {
		const { botId, name, bmId } = req.body || {};
		if (!botId || !name || !bmId) {
			return res.status(400).json({ error: "botId, name and bmId required" });
		}
		try {
			const result = botManager.removeTrackedGroupMember(botId, name, bmId);
			if (!result) return res.status(404).json({ error: "bot not running" });
			res.json(result);
		} catch (err) {
			res.status(500).json({ error: "couldnt remove group member" });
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
