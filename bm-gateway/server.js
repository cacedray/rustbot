// HTTP surface of the gateway. Routes are thin: validate params, choose an
// endpoint family / cache key / TTL / priority, hand off to the pipeline, and
// pass the BattleMetrics JSON body through verbatim (callers keep parsing the
// shapes they already know). Errors come back as:
//   503 { blocked:true, kind, until, detail }   breaker open (ban/auth/rate/net/disabled)
//   504 { error:"queue-timeout" | ... }         budget congestion
//   404 { error:"notfound" }                    upstream 404 (an answer, not trouble)

const express = require("express");
const { GatewayError } = require("./lib/pipeline.js");

// TTLs per endpoint family. Roster is the hot path: N bots polling the same
// server collapse to one upstream call per window. Its TTL sits just under the
// node-bot poll interval (120s) so a bot's own consecutive polls always go
// fresh, while other bots on the same server — and !track/!tracki between polls —
// ride the cache (0 upstream). Keep the two in sync if either changes.
const TTL = {
	roster: 115 * 1000,
	server: 5 * 60 * 1000,
	serverSearch: 60 * 1000,
	player: 30 * 1000,
	playerSearch: 60 * 1000,
	playerMatch: 10 * 60 * 1000,
};

const NUMERIC_ID = /^\d{1,20}$/;

function buildApp({ pipeline, limiter, breaker, cache, ledger, config }) {
	const app = express();
	app.use(express.json());

	const respond = (res, promise) =>
		promise
			.then((body) => res.json(body))
			.catch((err) => {
				if (err instanceof GatewayError) {
					return res.status(err.status).json(err.payload);
				}
				console.log("[gateway] unexpected error:", err && err.stack ? err.stack : err);
				return res.status(500).json({ error: "internal" });
			});

	app.get("/health", (req, res) => res.json({ ok: true }));

	app.get("/stats", (req, res) => {
		res.json({
			now: Date.now(),
			config: {
				maxRpm: config.maxRpm,
				burst: config.burst,
				disabled: !!breaker.disabledReason,
				hasToken: config.hasToken,
			},
			breaker: { ...breaker.blockedInfo(), trips: breaker.trips },
			limiter: {
				tokens: Math.floor(limiter.tokens * 100) / 100,
				queued: limiter.queuedCount(),
			},
			cache: { size: cache.size, hits: cache.hits, misses: cache.misses },
			...ledger.snapshot(),
		});
	});

	// Server search (resolveServer: by connect IP or by name). q is the raw
	// filter[search] term BM gets.
	app.get("/v1/servers/search", (req, res) => {
		const q = (req.query.q || "").toString().trim();
		if (!q) return res.status(400).json({ error: "q required" });
		const pageSize = Math.min(Number(req.query.pageSize) || 10, 25);
		respond(
			res,
			pipeline.request({
				family: "server-search",
				cacheKey: `server-search:${q}:${pageSize}`,
				ttlMs: TTL.serverSearch,
				priority: "interactive",
				call: (bm) =>
					bm.get("/servers", {
						"filter[search]": q,
						"filter[game]": "rust",
						"page[size]": pageSize,
					}),
			}),
		);
	});

	// Server details (!wipe, resolution checks).
	app.get("/v1/servers/:id", (req, res, next) => {
		const { id } = req.params;
		if (!NUMERIC_ID.test(id)) return res.status(400).json({ error: "bad server id" });
		respond(
			res,
			pipeline.request({
				family: "server",
				cacheKey: `server:${id}`,
				ttlMs: TTL.server,
				priority: "interactive",
				call: (bm) => bm.get(`/servers/${id}`),
			}),
		);
	});

	// The whole current online roster in one upstream call (the hot path).
	app.get("/v1/servers/:id/roster", (req, res) => {
		const { id } = req.params;
		if (!NUMERIC_ID.test(id)) return res.status(400).json({ error: "bad server id" });
		respond(
			res,
			pipeline.request({
				family: "roster",
				cacheKey: `roster:${id}`,
				ttlMs: TTL.roster,
				priority: "background",
				call: (bm) => bm.get(`/servers/${id}`, { include: "player" }),
			}),
		);
	});

	// Name search, optionally scoped to one server. Registered BEFORE
	// /v1/players/:id so "search" isn't captured as a player id.
	app.get("/v1/players/search", (req, res) => {
		const q = (req.query.q || "").toString().trim();
		if (!q) return res.status(400).json({ error: "q required" });
		const serverId = (req.query.serverId || "").toString();
		if (serverId && !NUMERIC_ID.test(serverId)) {
			return res.status(400).json({ error: "bad server id" });
		}
		const pageSize = Math.min(Number(req.query.pageSize) || 50, 100);
		const params = { "filter[search]": q, "page[size]": pageSize };
		if (serverId) params["filter[servers]"] = serverId;
		respond(
			res,
			pipeline.request({
				family: "player-search",
				cacheKey: `player-search:${q}:${serverId}:${pageSize}`,
				ttlMs: TTL.playerSearch,
				priority: "interactive",
				call: (bm) => bm.get("/players", params),
			}),
		);
	});

	// Player profile; ?include=server adds per-server meta (serverStat).
	app.get("/v1/players/:id", (req, res) => {
		const { id } = req.params;
		if (!NUMERIC_ID.test(id)) return res.status(400).json({ error: "bad player id" });
		const includeServer = req.query.include === "server";
		respond(
			res,
			pipeline.request({
				family: "player",
				cacheKey: `player:${id}:${includeServer ? "server" : "plain"}`,
				ttlMs: TTL.player,
				priority: "interactive",
				call: (bm) => bm.get(`/players/${id}`, includeServer ? { include: "server" } : {}),
			}),
		);
	});

	// Steam ID -> BM player (only works for servers the token's org administrates).
	app.post("/v1/players/match", (req, res) => {
		const steamId = (req.body && req.body.steamId ? req.body.steamId : "").toString().trim();
		if (!/^7656119\d{10}$/.test(steamId)) {
			return res.status(400).json({ error: "bad steamId" });
		}
		respond(
			res,
			pipeline.request({
				family: "player-match",
				cacheKey: `player-match:${steamId}`,
				ttlMs: TTL.playerMatch,
				priority: "interactive",
				call: (bm) =>
					bm.post("/players/match", {
						data: [
							{ type: "identifier", attributes: { type: "steamID", identifier: steamId } },
						],
					}),
			}),
		);
	});

	return app;
}

module.exports = { buildApp, TTL };
