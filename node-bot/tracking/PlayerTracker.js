const { wipeMessage } = require("../rustplus/timeFormat.js");
const {
	serializeTracked,
	deserializeTracked,
} = require("../rustplus/trackedPlayersStore.js");
const { searchTerm, pickMatch } = require("./playerMatch.js");
const { makeLog } = require("../util/log.js");
const { parseOnlineSet, diffOnline } = require("./bmPoll.js");
const { createGatewayClient } = require("./gatewayClient.js");

// Player join/leave tracking via BattleMetrics. One tracker per bot (one bot =
// one Rust server). We never track by name internally — every input is resolved
// to a stable BattleMetrics player id, then we poll that player's per-server
// online state and announce transitions in team chat.
//
// All BattleMetrics traffic goes through the bm-gateway (BM_GATEWAY_URL) — this
// process NEVER talks to api.battlemetrics.com directly. The gateway owns the
// token, the global request budget, the response cache (N bots on one server
// share one upstream roster call) and the ban-aware circuit breaker; when it
// answers 503 {blocked, kind, until} we mirror that into a local skip-window so
// polls stay quiet and !track can explain what's going on.
//
// Limitations: BattleMetrics only has player data for servers that expose their
// player list (Facepunch official and some others hide it — those can't be
// tracked). Online state updates lag real life by ~1-2 min (BM's scrape
// cadence). The tracked list is persisted through the backend (per bot) and
// reloaded on start(), so it survives restarts/redeploys; online state itself is
// re-derived from BattleMetrics on load.

const POLL_INTERVAL_MS = 60000;
// A name match who hasn't been seen on THIS server within this window is irrelevant for
// !track — you only track someone to catch them coming online, and they're not coming. Used
// to trim BM's name search (which returns anyone ever seen here under any past alias).
const RELEVANCE_DAYS = 30;
const RELEVANCE_MS = RELEVANCE_DAYS * 24 * 60 * 60 * 1000;
const STEAMID64_RE = /^7656119\d{10}$/;
// Local skip-window when the gateway is unreachable or answers blocked without
// an expiry (disabled / no-token).
const GATEWAY_DOWN_BACKOFF_MS = 2 * 60 * 1000;
const BLOCKED_NO_EXPIRY_BACKOFF_MS = 5 * 60 * 1000;

class PlayerTracker {
	// `bmClient` is injectable for tests; defaults to the real gateway client.
	constructor(rustbot, bmClient = null) {
		this.rustbot = rustbot;
		this.log = makeLog("tracker").child(rustbot.botId);
		this.gatewayUrl = process.env.BM_GATEWAY_URL || "";
		this.bm = bmClient || createGatewayClient(this.gatewayUrl);
		this.bmServerId = null; // resolved BM server id for this bot's server
		this.serverResolved = false; // whether we've attempted resolution
		this.tracked = new Map(); // bmPlayerId(string) -> { name, online }
		this.interval = null;
		this.bmBlockedUntil = 0; // epoch ms; gateway calls are skipped until then
		this.bmBlockKind = null; // why (ip-ban / auth / rate / disabled / gateway-down / ...)
		// False until online states were seeded from a real roster read. The first
		// successful poll after a gap seeds silently instead of announcing a burst
		// of stale "joined/left" transitions.
		this.stateSeeded = false;
	}

	bmBlocked() {
		return Date.now() < this.bmBlockedUntil;
	}

	// All gateway calls funnel through here: skipped while a local skip-window is
	// active, and gateway "blocked" answers set the next window (the gateway owns
	// the real backoff; this just keeps our polls quiet and our replies honest).
	// Returns the BattleMetrics JSON body, or null.
	async bmGet(path, params) {
		if (!this.gatewayUrl || this.bmBlocked()) return null;
		return this._handleGatewayResult(await this.bm.get(path, params));
	}

	async bmPost(path, body) {
		if (!this.gatewayUrl || this.bmBlocked()) return null;
		return this._handleGatewayResult(await this.bm.post(path, body));
	}

	_handleGatewayResult(res) {
		if (!res) return null;
		if (res.netError) {
			this._setBlock("gateway-down", Date.now() + GATEWAY_DOWN_BACKOFF_MS,
				`bm-gateway unreachable (${res.message})`);
			return null;
		}
		if (res.ok) {
			if (this.bmBlockKind) {
				this.log.info("BattleMetrics reachable again");
				this.bmBlockKind = null;
			}
			return res.body;
		}
		if (res.status === 503 && res.body && res.body.blocked) {
			const until =
				typeof res.body.until === "number" && res.body.until > Date.now()
					? res.body.until
					: Date.now() + BLOCKED_NO_EXPIRY_BACKOFF_MS;
			this._setBlock(res.body.kind || "blocked", until, res.body.detail || "blocked");
			return null;
		}
		// 404 (an answer about one resource), 504 budget congestion, 4xx/5xx —
		// no local window; the gateway is reachable and owns any real backoff.
		return null;
	}

	_setBlock(kind, until, detail) {
		this.bmBlockedUntil = until;
		if (kind !== this.bmBlockKind) {
			this.log.info(
				`BattleMetrics blocked (${kind}): ${detail}; quiet for ${Math.max(1, Math.round((until - Date.now()) / 60000))}m`,
			);
			this.bmBlockKind = kind;
		}
	}

	// What to tell the team when lookups are off, depending on why.
	blockedReplyText() {
		if (this.bmBlockKind === "disabled" || this.bmBlockKind === "no-token") {
			return "Player tracking is disabled on this host right now.";
		}
		if (this.bmBlockKind === "gateway-down") {
			return "The tracking service is unreachable right now - try again later.";
		}
		return "BattleMetrics is blocking requests from this host right now - tracking paused, try again later.";
	}

	// Reply on both surfaces. `game` goes to in-game team chat (ASCII-sanitized by
	// RustPlusBot — servers drop non-ASCII chat with message_not_sent). `discord`
	// (defaults to `game`) is posted to the bound channel verbatim, so Unicode player
	// names render correctly there even when in-game shows them as "?". Discord can also
	// carry a longer variant (e.g. more candidates) than the cramped in-game line.
	reply(game, discord) {
		this.log.info("reply:", game);
		this.rustbot.replyDual(
			game,
			discord === undefined ? game : discord,
			(resp) => {
				const err = resp && resp.response && resp.response.error;
				if (err) this.log.info("chat send rejected:", JSON.stringify(err));
			},
		);
	}

	// Called from RustPlusBot.startUp(). Resolves the BM server id, reloads the
	// persisted tracked list, then polls.
	async start() {
		if (this.stopped) return; // the bot was torn down while we were resolving
		if (!this.gatewayUrl) {
			this.log.info("no BM_GATEWAY_URL set; tracking disabled");
			return;
		}
		await this.resolveServer();
		await this.load();
		// Re-check: the two awaits above are network round-trips, and the bot can be
		// stopped inside them. Arming the poll after that would resurrect the leak.
		if (this.stopped) return;
		if (this.interval) clearInterval(this.interval);
		this.interval = setInterval(() => this.poll(), POLL_INTERVAL_MS);
	}

	// Reload the persisted tracked list from the backend and seed current online state
	// (one roster read, not one call per player) so the next poll only announces
	// genuine transitions. Best-effort: any failure just leaves the list empty or
	// unseeded (tracking still works, it just didn't survive / seeds on first poll).
	async load(attempt = 0) {
		try {
			const stored = await this.rustbot.botManager.getTrackedPlayers(
				this.rustbot.botId,
			);
			if (stored === undefined) {
				// Backend-token race right after a container start: the backend pushes
				// this bot before OUR backend login has landed. Retry instead of
				// silently starting with an empty list until the next restart.
				// Held so stop() can clear it — a bare setTimeout here outlived the bot
				// and reloaded state into a torn-down instance.
				if (attempt < 5) {
					this.reloadTimer = setTimeout(() => this.load(attempt + 1), 20000);
				} else {
					this.log.warn("tracked-player reload gave up (backend unreachable)");
				}
				return;
			}
			const entries = deserializeTracked(stored);
			if (!entries.length) return;
			const onlineSet = await this.fetchOnlineSet();
			for (const { id, name } of entries) {
				const online = onlineSet ? onlineSet.has(String(id)) : false;
				this.tracked.set(id, { name, online });
			}
			this.stateSeeded = onlineSet !== null;
			this.log.info(
				`reloaded ${entries.length} tracked player(s) from backend` +
					(onlineSet ? "" : " (online state pending — BM unavailable)"),
			);
		} catch (err) {
			this.log.info("failed to reload tracked players:", err.message);
		}
	}

	// The server's current online roster as a Set of BM player ids, in ONE gateway
	// call (cached there across all bots on this server). null when unavailable.
	async fetchOnlineSet() {
		if (!this.bmServerId) return null;
		const body = await this.bmGet(`/v1/servers/${this.bmServerId}/roster`);
		return body ? parseOnlineSet(body) : null;
	}

	// Push the whole tracked set to the backend (full-set replace). Fire-and-forget;
	// called after every add/remove.
	persist() {
		try {
			this.rustbot.botManager.saveTrackedPlayers(
				this.rustbot.botId,
				serializeTracked(this.tracked),
			);
		} catch (err) {
			this.log.info("failed to persist tracked players:", err.message);
		}
	}

	// Called from RustPlusBot.stop(). Until that call existed this whole method was
	// dead code, and every stopped bot left its 60s poll ticking for the life of the
	// process.
	stop() {
		this.stopped = true;
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
		if (this.reloadTimer) {
			clearTimeout(this.reloadTimer);
			this.reloadTimer = null;
		}
	}

	// Map wipe: the people worth tracking change with the map, so the list resets
	// each wipe (the wipe announcement in RustPlusBot covers the messaging — no
	// reply here). Returns how many entries were dropped.
	clearAllForWipe() {
		const count = this.tracked.size;
		if (count === 0) return 0;
		this.tracked.clear();
		this.persist();
		return count;
	}

	// Find this bot's Rust server on BattleMetrics. The IP the Rust+ companion connects to
	// (this.rustbot.server) is frequently a proxy/edge IP for premium communities (Rustoria,
	// Rusticated, ...) and does NOT equal the game-server IP BattleMetrics lists — so the
	// exact-IP search silently finds nothing. We try IP first (cheap and exact when it works),
	// then fall back to the server's name + map seed/size from Rust+ getInfo.
	async resolveServer() {
		if (this.bmBlocked()) return; // don't burn calls (or log noise) during a backoff
		this.serverResolved = true;
		const ip = this.rustbot.server;

		const byIp = await this.findServerByIp(ip);
		if (byIp) return this.useResolvedServer(byIp, `ip ${ip}`);

		const info = this.rustbot.serverInfo || {};
		const name = this.rustbot.serverName || info.name;
		if (name) {
			const byName = await this.findServerByName(name, info);
			if (byName) return this.useResolvedServer(byName, `name "${name}"`);
		}

		if (this.bmBlocked()) return; // failed because the API is blocked, not missing
		this.log.info(
			`no BattleMetrics server found for ${ip}` +
				(name ? ` / "${name}"` : "") +
				"; tracking unavailable",
		);
	}

	useResolvedServer(srv, how) {
		this.bmServerId = srv.id;
		this.log.info(
			`resolved BM server ${srv.id} (${srv.attributes.name}) via ${how}`,
		);
	}

	// Exact-IP match — works only for servers whose Rust+ connect IP equals their public
	// (BattleMetrics-listed) game IP. Prefers an online listing. Returns the server or null.
	async findServerByIp(ip) {
		const data = await this.bmGet("/v1/servers/search", { q: ip, pageSize: 10 });
		if (!data) return null;
		const exact = (data.data || []).filter((s) => s.attributes.ip === ip);
		return exact.find((s) => s.attributes.status === "online") || exact[0] || null;
	}

	// Match by the server's name (from Rust+ getInfo). Same-named entries across regions/wipes
	// are disambiguated by map seed + size when we have them; if the name doesn't line up
	// exactly we fall back to any listing whose world (seed+size) matches ours. Prefers online.
	async findServerByName(name, info) {
		const data = await this.bmGet("/v1/servers/search", { q: name, pageSize: 10 });
		if (!data) return null;
		const results = data.data || [];

		const seed = info.seed != null ? String(info.seed) : null;
		const size = info.mapSize != null ? String(info.mapSize) : null;
		const worldMatch = (s) => {
			if (seed == null || size == null) return false;
			const d = s.attributes.details || {};
			return String(d.rust_world_seed) === seed && String(d.rust_world_size) === size;
		};

		const want = name.trim().toLowerCase();
		let pool = results.filter(
			(s) => (s.attributes.name || "").trim().toLowerCase() === want,
		);
		if (!pool.length) pool = results.filter(worldMatch); // name drifted; trust the world
		if (!pool.length) return null;

		return (
			pool.find((s) => worldMatch(s) && s.attributes.status === "online") ||
			pool.find(worldMatch) ||
			pool.find((s) => s.attributes.status === "online") ||
			pool[0]
		);
	}

	// Resolve a user-typed argument to a single BM player.
	// -> { ok:true, id, name } | { ok:false, reason, candidates? }
	async resolvePlayer(arg) {
		const q = (arg || "").trim();
		if (!q) return { ok: false, reason: "empty" };
		if (this.bmBlocked()) return { ok: false, reason: "bm-blocked" };

		// Steam ID64 -> identifier match (only works if our token can see this player).
		if (STEAMID64_RE.test(q)) return this.resolveBySteamId(q);

		// Plain number -> try as a BM player id directly, fall back to a name search.
		if (/^\d+$/.test(q)) {
			const data = await this.bmGet(`/v1/players/${q}`);
			if (data) return { ok: true, id: data.data.id, name: data.data.attributes.name };
			if (this.bmBlocked()) return { ok: false, reason: "error" };
			return this.resolveByName(q); // unknown id (404) — maybe a numeric name
		}

		return this.resolveByName(q);
	}

	// BattleMetrics only exposes Steam IDs (and matches them) for players whose data your
	// token's org owns (i.e. servers you administrate). For a public token this almost
	// always returns nothing — hence the explicit "unsupported" reason rather than a
	// misleading "not found".
	async resolveBySteamId(steamId) {
		const data = await this.bmPost("/v1/players/match", { steamId });
		const hit = data && Array.isArray(data.data) ? data.data[0] : null;
		const pid =
			hit && hit.relationships && hit.relationships.player &&
			hit.relationships.player.data && hit.relationships.player.data.id;
		if (!pid) return { ok: false, reason: "steamid-unsupported" };
		const pd = await this.bmGet(`/v1/players/${pid}`);
		if (pd) return { ok: true, id: pid, name: pd.data.attributes.name };
		return { ok: true, id: pid, name: steamId };
	}

	// Resolve a typed name to one player on THIS server. BM's name search seeds on the most
	// distinctive token (clan tags stripped), then we rank by name against the full query.
	// But names alone can't separate same-named players (two "Тазалаг"), and the search
	// returns anyone ever seen here under any past alias — so we enrich the best matches with
	// this server's per-player stats, drop everyone not seen in the last RELEVANCE_DAYS, and
	// rank the rest by online-now, then most hours played, then most recently seen.
	async resolveByName(q) {
		const candidates = await this.searchByName(searchTerm(q) || q);
		if (candidates === null) return { ok: false, reason: "error" };

		const match = pickMatch(candidates, q);
		if (match.type === "none") return { ok: false, reason: "notfound" };

		// The subset worth a per-player stat lookup: the clear winner, else the all-token
		// matches, else the top token matches. Capped so a common name can't fan out to 50
		// BM calls.
		const pool = (
			match.type === "one"
				? [match.player]
				: match.strong && match.strong.length
					? match.strong
					: match.candidates
		).slice(0, 15);

		const now = Date.now();
		const annotated = (
			await Promise.all(
				pool.map(async (c) => {
					const stat = await this.serverStat(c.id);
					return stat ? { ...c, ...stat } : null;
				}),
			)
		).filter(Boolean);

		const recent = annotated.filter(
			(c) => c.lastSeen && now - c.lastSeen <= RELEVANCE_MS,
		);

		// Matched the name but nobody's set foot here in the last 30 days -> not worth it.
		if (recent.length === 0) {
			if (!annotated.length) return { ok: false, reason: "notfound" };
			const newest = annotated.sort((a, b) => b.lastSeen - a.lastSeen)[0];
			return { ok: false, reason: "stale", name: newest.name };
		}

		recent.sort(
			(a, b) =>
				(b.online ? 1 : 0) - (a.online ? 1 : 0) ||
				b.timePlayed - a.timePlayed ||
				b.lastSeen - a.lastSeen,
		);

		// A single relevant match, or exactly one online among several, is who you meant.
		const online = recent.filter((c) => c.online);
		if (recent.length === 1 || online.length === 1) {
			const pick = online.length === 1 ? online[0] : recent[0];
			return { ok: true, id: pick.id, name: pick.name };
		}

		return {
			ok: false,
			reason: "ambiguous",
			candidates: recent.map((c) => ({
				id: c.id,
				name: c.name,
				online: c.online,
				hours: Math.round(c.timePlayed / 3600),
				daysAgo: Math.floor((now - c.lastSeen) / 86400000),
			})),
		};
	}

	// Returns [{id,name}] candidates for a search term, scoped to this server, or null on
	// API error. Larger page so ranking has a real pool to work with.
	async searchByName(term) {
		const params = { q: term, pageSize: 50 };
		if (this.bmServerId) params.serverId = this.bmServerId;
		const data = await this.bmGet("/v1/players/search", params);
		if (!data) return null;
		return (data.data || []).map((p) => ({ id: p.id, name: p.attributes.name }));
	}

	async track(arg) {
		if (!this.gatewayUrl) {
			this.reply("Tracking disabled (no tracking service configured).");
			return;
		}
		if (!this.serverResolved || !this.bmServerId) await this.resolveServer();
		if (!this.bmServerId) {
			this.reply(
				this.bmBlocked()
					? this.blockedReplyText()
					: "This server isn't on BattleMetrics (or hides players) — can't track here.",
			);
			return;
		}

		const res = await this.resolvePlayer(arg);
		this.log.info(
			`!track ${JSON.stringify(arg)} bmServerId=${this.bmServerId} ->`,
			JSON.stringify(res),
		);
		if (!res.ok) {
			if (res.reason === "empty")
				this.reply('Usage: !track "<name | BM id>"');
			else if (res.reason === "notfound")
				this.reply(
					`No player matching "${arg}" seen on this server (try their exact in-game name or a BM id).`,
				);
			else if (res.reason === "steamid-unsupported")
				this.reply(
					"Can't resolve a Steam ID via BattleMetrics here (it only exposes Steam IDs for servers you administrate). Track by name instead.",
				);
			else if (res.reason === "bm-blocked")
				this.reply(this.blockedReplyText());
			else if (res.reason === "stale")
				this.reply(
					`Closest match ${res.name} hasn't played here in the last ${RELEVANCE_DAYS} days - not tracking.`,
				);
			else if (res.reason === "ambiguous") {
				const game = (c) => `${c.name}${c.online ? " [online]" : ""} (id ${c.id})`;
				const disc = (c) =>
					`${c.name} - ${c.hours}h here, last seen ${c.daysAgo}d ago${c.online ? ", ONLINE now" : ""} (id ${c.id})`;
				// In-game chat is cramped: top 5 on one comma line. Discord can breathe: up to
				// 12, one per line, with playtime + recency + the real (unsanitized) names.
				const gameMsg = `Multiple recent players match - re-run with an id: ${res.candidates
					.slice(0, 5)
					.map(game)
					.join(", ")}`;
				const discordMsg = `Multiple recent players match - re-run with !track <id>:\n${res.candidates
					.slice(0, 12)
					.map(disc)
					.join("\n")}`;
				this.reply(gameMsg, discordMsg);
			} else
				this.reply("BattleMetrics lookup failed, try again.");
			return;
		}

		if (this.tracked.has(res.id)) {
			this.reply(`Already tracking ${res.name}.`);
			return;
		}

		// Seed current state so we only announce on the next change.
		const online = (await this.isOnline(res.id)) === true;
		this.tracked.set(res.id, { name: res.name, online });
		this.persist();
		this.reply(
			`Now tracking ${res.name} (currently ${online ? "online" : "offline"}).`,
		);
	}

	// !wipe — report this server's last (and next, if known) wipe from BattleMetrics.
	async wipe() {
		if (!this.gatewayUrl) {
			this.reply("Wipe lookup disabled (no tracking service configured).");
			return;
		}
		if (!this.serverResolved || !this.bmServerId) await this.resolveServer();
		if (!this.bmServerId) {
			this.reply(
				this.bmBlocked()
					? this.blockedReplyText()
					: "This server isn't on BattleMetrics — can't get wipe info.",
			);
			return;
		}
		const data = await this.bmGet(`/v1/servers/${this.bmServerId}`);
		if (!data) {
			this.reply("BattleMetrics wipe lookup failed, try again.");
			return;
		}
		const details =
			(data.data && data.data.attributes && data.data.attributes.details) || {};
		this.reply(wipeMessage(details.rust_last_wipe, details.rust_next_wipe));
	}

	async untrack(arg) {
		const q = (arg || "").trim().toLowerCase();
		if (!q) {
			this.reply('Usage: !untrack "<name | id>"');
			return;
		}
		for (const [id, info] of this.tracked) {
			if (
				id === q ||
				info.name.toLowerCase() === q ||
				info.name.toLowerCase().includes(q)
			) {
				this.tracked.delete(id);
				this.persist();
				this.reply(`Stopped tracking ${info.name}.`);
				return;
			}
		}
		this.reply(`Not tracking "${arg}".`);
	}

	list() {
		if (this.tracked.size === 0) {
			this.reply("Not tracking anyone.");
			return;
		}
		const lines = [...this.tracked.values()]
			.map((i) => `${i.name}${i.online ? " (online)" : ""}`)
			.join(", ");
		this.reply(`Tracking: ${lines}`);
	}

	// This player's stats on THIS server from one gateway call: { online, timePlayed
	// (seconds, lifetime on this server), lastSeen (epoch ms) }; null on API error.
	// include=server returns ALL the player's servers with per-server meta — we pick out
	// ours. A player with no record here comes back zeroed (treated as stale by
	// resolveByName). Used by !track resolution/seed only — the poll reads the roster
	// in one call instead.
	async serverStat(bmId) {
		const data = await this.bmGet(`/v1/players/${bmId}`, { include: "server" });
		if (!data) return null;
		const srv = (data.included || []).find(
			(s) => s.type === "server" && s.id === this.bmServerId,
		);
		const meta = (srv && srv.meta) || {};
		return {
			online: !!meta.online,
			timePlayed: meta.timePlayed || 0,
			lastSeen: meta.lastSeen ? Date.parse(meta.lastSeen) : 0,
		};
	}

	// True/false if the player currently shows online on THIS server; null on error.
	async isOnline(bmId) {
		const stat = await this.serverStat(bmId);
		return stat ? stat.online : null;
	}

	// One roster read per pass. Skipped while BM is backing off, and while the game
	// socket is down (announcements would be lost; transitions announce after reconnect).
	async poll() {
		if (this.stopped) return;
		if (!this.bmServerId || this.tracked.size === 0) return;
		if (this.bmBlocked()) return;
		const rp = this.rustbot.rustplus;
		if (!rp || !rp.websocket || !rp.isConnected()) return;

		const onlineSet = await this.fetchOnlineSet();
		if (!onlineSet) return; // API/shape trouble; don't fabricate transitions

		if (!this.stateSeeded) {
			// First real read after a gap (start during an outage, ban lift): adopt the
			// states silently — announcing them would be a burst of stale transitions.
			for (const [id, info] of this.tracked) info.online = onlineSet.has(String(id));
			this.stateSeeded = true;
			return;
		}

		for (const { name, online } of diffOnline(this.tracked, onlineSet)) {
			this.reply(`${name} ${online ? "joined" : "left"} the server.`);
		}
	}
}

module.exports = PlayerTracker;
