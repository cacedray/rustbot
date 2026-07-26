// HTTP surface of the gateway. Routes are thin: validate params, choose an
// endpoint family / cache key / TTL / priority, hand off to the pipeline, and
// pass the BattleMetrics JSON body through verbatim (callers keep parsing the
// shapes they already know). Errors come back as:
//   503 { blocked:true, kind, until, detail }        breaker open (ban/auth/rate/net/disabled)
//   503 { blocked:false, error:"upstream", kind, detail }  one-off upstream failure,
//                                               breaker still closed — retrying is fine
//   504 { error:"queue-timeout" | ... }         budget congestion
//   404 { error:"notfound" }                    upstream 404 (an answer, not trouble —
//                                               negative-cached briefly by the pipeline)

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
};

const NUMERIC_ID = /^\d{1,20}$/;

function buildApp({ pipeline, limiter, breaker, cache, ledger, config }) {
	const app = express();
	// (No body parser: the only POST route, /v1/players/match, went with the
	// search/match removal — every remaining route is a GET.)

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

	// Player profile; ?include=server adds per-server meta (serverStat).
	// /v1/players/search and POST /v1/players/match used to live here too —
	// removed 2026-07 as unused budget drains: no caller anywhere in the
	// monorepo (node-bot resolves names against the roster and never had a
	// working match path — the token owns no servers), and each hit cost real
	// upstream budget. GET /v1/players/search now falls into :id validation
	// (400), match answers express's 404.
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

	return app;
}

module.exports = { buildApp, TTL };
