const { wipeMessage, formatDuration } = require("../rustplus/timeFormat.js");
const {
	serializeTracked,
	deserializeTracked,
} = require("../rustplus/trackedPlayersStore.js");
const { makeLog } = require("../util/log.js");
const { parseOnlineMap, matchRosterName, diffOnlineNamed } = require("./bmPoll.js");
const { createGatewayClient } = require("./gatewayClient.js");

// Player join/leave tracking via BattleMetrics. One tracker per bot (one bot =
// one Rust server). We track by a stable BattleMetrics player id, NEVER by name —
// the name a player typed at !track time is remembered only as a label, so someone
// who renames still gets tracked and we can announce "NewName (oldName, id)".
//
// Two ways in, both cheap on API calls (the whole point — see 2026-06 IP ban):
//   !track <name>  — resolve the name against THIS server's live online roster
//                    (the same read the poll already does; a warm gateway cache
//                    means zero BattleMetrics calls). Only binds an ONLINE player,
//                    since the roster only lists who's online.
//   !tracki <id>   — bind a BM player id directly. Roster/cache first (0 calls if
//                    they're online or the roster is warm); a dedicated
//                    GET /players/{id} happens ONLY for an offline id (to fetch a name).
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
// tracked). Online state lags real life by a couple minutes (BM's scrape cadence
// plus our poll). The tracked list is persisted through the backend (per bot) and
// reloaded on start(), so it survives restarts/redeploys; online state itself is
// re-derived from the roster on load.

// One roster read per server every 2 minutes. The gateway caches the roster (TTL
// tuned just under this) so multiple bots on the same server collapse to one
// upstream call, and a !track between polls is usually a cache hit (0 BM calls).
const POLL_INTERVAL_MS = 120000;
// Local skip-window when the gateway is unreachable or answers blocked without
// an expiry (disabled / no-token).
const GATEWAY_DOWN_BACKOFF_MS = 2 * 60 * 1000;
const BLOCKED_NO_EXPIRY_BACKOFF_MS = 5 * 60 * 1000;
// In-poll retry cadence for an unresolved BM server id (the gateway-still-
// booting race). Slow on purpose: it costs 1–2 search calls per attempt.
const RESOLVE_RETRY_MS = 10 * 60 * 1000;

class PlayerTracker {
	// Ceiling on the flat tracked list. See bind() for why it exists.
	static MAX_TRACKED = 100;

	// `bmClient` is injectable for tests; defaults to the real gateway client.
	constructor(rustbot, bmClient = null) {
		this.rustbot = rustbot;
		this.log = makeLog("tracker").child(rustbot.botId);
		this.gatewayUrl = process.env.BM_GATEWAY_URL || "";
		this.bm = bmClient || createGatewayClient(this.gatewayUrl, fetch, rustbot.botId);
		this.bmServerId = null; // resolved BM server id for this bot's server
		this.serverResolved = false; // whether we've attempted resolution
		this.nextResolveAt = 0; // earliest next in-poll resolution retry (epoch ms)
		// bmPlayerId(string) -> { trackedName, lastName, online }. trackedName is the
		// immutable label from !track time; lastName is the freshest name seen in the
		// roster; online is runtime state (re-derived from the roster).
		this.tracked = new Map();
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
		// 401 is OUR misconfiguration, not congestion: the gateway wants
		// x-gateway-key and this process either has no BM_GATEWAY_KEY or has the
		// wrong one. It used to fall into the silent branch below, so rotating
		// the key on the gateway and not here killed tracking fleet-wide with
		// nothing in the log and a "lookup failed, try again" for users.
		if (res.status === 401 || res.status === 403) {
			this._setBlock(
				"gateway-auth",
				Date.now() + GATEWAY_DOWN_BACKOFF_MS,
				"bm-gateway rejected our key - set BM_GATEWAY_KEY on this process to the gateway's value",
			);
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
	// names render correctly there even when in-game shows them as "?".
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
	// persisted tracked list, then polls. A bot that booted straight into
	// hibernation skips the server resolution — those are gateway (and so BM)
	// calls for a server nobody plays on; resumeFromHibernation() resolves
	// lazily when a teammate returns. (load() still runs for the tracked list,
	// but its roster seed is a no-op without a bmServerId — zero gateway calls.)
	async start() {
		if (this.stopped) return; // the bot was torn down while we were resolving
		if (!this.gatewayUrl) {
			this.log.info("no BM_GATEWAY_URL set; tracking disabled");
			return;
		}
		if (!this.rustbot.hibernating) await this.resolveServer();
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
				//
				// NEVER give up outright: "5 tries then empty forever" meant a longer
				// backend outage silently lost the whole tracked list for the life of
				// the process (and the next persist() then overwrote the stored copy
				// with that empty state). After the fast attempts, fall back to a slow
				// forever-retry.
				if (attempt < 5) {
					this.reloadTimer = setTimeout(() => this.load(attempt + 1), 20000);
				} else {
					this.log.warn("tracked-player reload still failing - next attempt in 5min");
					this.reloadTimer = setTimeout(() => this.load(attempt + 1), 5 * 60 * 1000);
				}
				return;
			}
			// Legacy + current stored shape is { bmId: name } — that `name` IS the
			// remembered trackedName, so old lists load unchanged (no migration).
			const entries = deserializeTracked(stored);
			if (!entries.length) return;
			const onlineMap = await this.fetchOnlineMap();
			for (const { id, name } of entries) {
				const key = String(id);
				// A late-landing reload must not overwrite players the user
				// (re-)tracked while the backend was unreachable — the in-memory
				// entry is fresher than the stored snapshot.
				if (this.tracked.has(key)) continue;
				const online = onlineMap ? onlineMap.has(key) : false;
				const fresh = online ? onlineMap.get(key) : "";
				const entry = {
					trackedName: name,
					lastName: fresh || name,
					online,
				};
				// "seen Xm ago" (dashboard + !online). In-memory only, same
				// trade-off as the group flags: unknown after a restart until a
				// roster read catches them online.
				if (online) entry.lastSeenAt = Date.now();
				this.tracked.set(key, entry);
			}
			this.stateSeeded = onlineMap !== null;
			this.log.info(
				`reloaded ${entries.length} tracked player(s) from backend` +
					(onlineMap ? "" : " (online state pending — BM unavailable)"),
			);
		} catch (err) {
			this.log.info("failed to reload tracked players:", err.message);
		}
	}

	// The server's current online roster as Map<bmId, currentName>, in ONE gateway
	// call (cached there across all bots on this server). null when unavailable.
	async fetchOnlineMap() {
		if (!this.bmServerId) return null;
		const body = await this.bmGet(`/v1/servers/${this.bmServerId}/roster`);
		return body ? parseOnlineMap(body) : null;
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
	// dead code, and every stopped bot left its poll ticking for the life of the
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

	// Undo a stop() that was a PAUSE, not a teardown. stop() is terminal on
	// purpose — it is what a bot being torn down calls, and start() refuses
	// forever afterwards so a late async resolution cannot resurrect a poll.
	// The pairing latch borrows stop() to stop spending on a server that refuses
	// every request, and that one really does come back, so it says so.
	resume() {
		this.stopped = false;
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
	//
	// A relay bot (docs/rustplus-relay.md) may have no ip at all, so the IP search is
	// skipped rather than sent with an empty query; and one that never connected has
	// no getInfo name yet, so the name the backend stored for it is the last fallback.
	async resolveServer() {
		if (this.bmBlocked()) return; // don't burn calls (or log noise) during a backoff
		this.serverResolved = true;
		const ip = this.rustbot.server;

		const info = this.rustbot.serverInfo || {};

		const byIp = ip ? await this.findServerByIp(ip, info) : null;
		if (byIp) return this.useResolvedServer(byIp, `ip ${ip}`);

		const name = this.rustbot.serverName || info.name || this.rustbot.storedName;
		if (name) {
			const byName = await this.findServerByName(name, info);
			if (byName) return this.useResolvedServer(byName, `name "${name}"`);
		}

		if (this.bmBlocked()) return; // failed because the API is blocked, not missing
		this.log.info(
			`no BattleMetrics server found for ${ip || "(no ip)"}` +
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

	// Does this BM listing describe the world we are actually connected to?
	// Always false while we don't know our own seed/size (serverInfo not landed),
	// so callers fall through to their other preferences rather than matching
	// nothing at all.
	worldMatcher(info) {
		const seed = info && info.seed != null ? String(info.seed) : null;
		const size = info && info.mapSize != null ? String(info.mapSize) : null;
		return (s) => {
			if (seed == null || size == null) return false;
			const d = (s.attributes && s.attributes.details) || {};
			return (
				String(d.rust_world_seed) === seed && String(d.rust_world_size) === size
			);
		};
	}

	// Exact-IP match — works only for servers whose Rust+ connect IP equals their public
	// (BattleMetrics-listed) game IP. Returns the server or null.
	//
	// One IP routinely hosts MANY Rust servers (Facepunch ran a 4500 and a 3750
	// world on ours), and BM's search order is not stable, so "first online with
	// this IP" is effectively a coin flip between different worlds — it bound the
	// wrong server live on 2026-07-30. Disambiguate by the world we're actually
	// on (seed+size) first, exactly like findServerByName does; the old
	// online/first preference stays as the fallback for when serverInfo hasn't
	// landed yet or BM carries no world details.
	async findServerByIp(ip, info) {
		const data = await this.bmGet("/v1/servers/search", { q: ip, pageSize: 10 });
		if (!data) return null;
		const exact = (data.data || []).filter((s) => s.attributes.ip === ip);
		const worldMatch = this.worldMatcher(info);
		return (
			exact.find((s) => worldMatch(s) && s.attributes.status === "online") ||
			exact.find(worldMatch) ||
			exact.find((s) => s.attributes.status === "online") ||
			exact[0] ||
			null
		);
	}

	// Match by the server's name (from Rust+ getInfo). Same-named entries across regions/wipes
	// are disambiguated by map seed + size when we have them; if the name doesn't line up
	// exactly we fall back to any listing whose world (seed+size) matches ours. Prefers online.
	async findServerByName(name, info) {
		const data = await this.bmGet("/v1/servers/search", { q: name, pageSize: 10 });
		if (!data) return null;
		const results = data.data || [];

		const worldMatch = this.worldMatcher(info);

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

	// Shared guard for both !track and !tracki: make sure this bot's server is
	// resolved on BattleMetrics, else reply why and return false.
	async ensureServer() {
		if (!this.gatewayUrl) {
			this.reply("Tracking disabled (no tracking service configured).");
			return false;
		}
		if (!this.serverResolved || !this.bmServerId) await this.resolveServer();
		if (!this.bmServerId) {
			this.reply(
				this.bmBlocked()
					? this.blockedReplyText()
					: "This server isn't on BattleMetrics (or hides players) — can't track here.",
			);
			return false;
		}
		return true;
	}

	// Commit a resolved id+name to the tracked set and confirm. The bmId (string) is
	// the durable key; the name is the remembered label.
	bind(id, name, online) {
		const key = String(id);
		// The tracked map is persisted whole on every change and rides the 2s
		// dashboard push, and !track/!tracki are open to anyone in team chat.
		// Unbounded, a loop grows one Mongo document until every write to that
		// bot fails. A hundred names is far more than a team watches.
		if (!this.tracked.has(key) && this.tracked.size >= PlayerTracker.MAX_TRACKED) {
			this.reply(
				`Tracking list is full (${PlayerTracker.MAX_TRACKED}). Remove someone with !untrack first.`,
			);
			return;
		}
		const label = String(name == null || name === "" ? key : name);
		const entry = { trackedName: label, lastName: label, online: !!online };
		if (entry.online) entry.lastSeenAt = Date.now();
		this.tracked.set(key, entry);
		this.persist();
		this.reply(`Now tracking ${label} (${key}), currently ${online ? "online" : "offline"}.`);
	}

	// !track <name> — resolve a name against this server's LIVE online roster (one
	// cache-first read; usually 0 BM calls). Binds only an online, uniquely-named
	// player; offline players are tracked by id via !tracki.
	async track(arg) {
		if (!(await this.ensureServer())) return;
		const name = (arg || "").trim();
		if (!name) {
			this.reply("Usage: !track [name]   (for an offline player use !tracki [BM id])");
			return;
		}

		const roster = await this.fetchOnlineMap();
		if (!roster) {
			this.reply(
				this.bmBlocked() ? this.blockedReplyText() : "BattleMetrics lookup failed, try again.",
			);
			return;
		}

		const matches = matchRosterName(roster, name);
		this.log.info(`!track ${JSON.stringify(name)} bmServerId=${this.bmServerId} -> ${matches.length} match(es)`);

		if (matches.length === 0) {
			this.reply(
				`No online player matching "${arg}" right now. If they're offline, track by id: !tracki [BM id].`,
			);
			return;
		}
		if (matches.length > 1) {
			const line = (m) => `${m.name} (${m.id})`;
			this.reply(
				`Multiple players online match — re-run with !tracki [id]: ${matches.slice(0, 5).map(line).join(", ")}`,
				`Multiple players online match — re-run with !tracki [id]:\n${matches.slice(0, 12).map(line).join("\n")}`,
			);
			return;
		}

		const { id, name: realName } = matches[0];
		if (this.tracked.has(String(id))) {
			this.reply(`Already tracking ${this.tracked.get(String(id)).trackedName}.`);
			return;
		}
		this.bind(id, realName, true); // in the roster => online
	}

	// !tracki <id> — bind a BM player id directly. Roster/cache first (0 BM calls
	// when they're online or the roster is warm); a GET /players/{id} happens only
	// for an offline id, purely to fetch a display name.
	async trackById(arg) {
		if (!(await this.ensureServer())) return;
		const id = (arg || "").trim();
		if (!/^\d{1,20}$/.test(id)) {
			this.reply("Usage: !tracki [BM player id]   (digits only — find it on battlemetrics.com)");
			return;
		}
		if (this.tracked.has(id)) {
			this.reply(`Already tracking ${this.tracked.get(id).trackedName}.`);
			return;
		}

		// Roster is needed anyway to seed online state — do it first so an online id
		// costs no extra call.
		const roster = await this.fetchOnlineMap();
		if (roster && roster.has(id)) {
			this.bind(id, roster.get(id), true);
			return;
		}
		if (!roster && this.bmBlocked()) {
			this.reply(this.blockedReplyText());
			return;
		}

		// Offline (or roster unavailable): one profile call for the name + to validate the id.
		const data = await this.bmGet(`/v1/players/${id}`);
		if (!data || !data.data) {
			this.reply(
				this.bmBlocked() ? this.blockedReplyText() : `No BattleMetrics player with id ${id}.`,
			);
			return;
		}
		const nm = data.data.attributes && data.data.attributes.name;
		this.bind(id, nm, false);
	}

	// !wipe — report this server's last (and next, if known) wipe from BattleMetrics.
	async wipe() {
		if (!(await this.ensureServer())) return;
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
			this.reply("Usage: !untrack [name | id]");
			return;
		}
		for (const [id, info] of this.tracked) {
			const tn = (info.trackedName || "").toLowerCase();
			const ln = (info.lastName || "").toLowerCase();
			if (id === q || tn === q || ln === q || tn.includes(q) || ln.includes(q)) {
				this.tracked.delete(id);
				this.persist();
				this.reply(`Stopped tracking ${info.trackedName}.`);
				return;
			}
		}
		this.reply(`Not tracking "${arg}".`);
	}

	// Web-dashboard remove (tracked panel X): silent — no team-chat line, the
	// page confirms in its own UI and the next snapshot push drops the row.
	untrackById(bmId) {
		const key = String(bmId || "");
		if (!this.tracked.has(key)) return false;
		this.tracked.delete(key);
		this.persist();
		return true;
	}

	list() {
		if (this.tracked.size === 0) {
			this.reply("Not tracking anyone.");
			return;
		}
		const lines = [...this.tracked.values()]
			.map((i) => {
				const renamed =
					i.lastName && i.lastName !== i.trackedName ? ` (now ${i.lastName})` : "";
				return `${i.trackedName}${renamed}${i.online ? " [online]" : ""}`;
			})
			.join(", ");
		this.reply(`Tracking: ${lines}`);
	}

	// Announcement wording. Same name: "Peter joined the server." After a rename the
	// current name leads and the tracked label + id follow: "Hans (Peter, 123) joined
	// the server." so the team recognizes who it is.
	formatTransition(t) {
		const verb = t.online ? "joined" : "left";
		const cur = t.currentName || t.trackedName;
		if (cur && t.trackedName && cur !== t.trackedName) {
			return `${cur} (${t.trackedName}, ${t.id}) ${verb} the server.`;
		}
		return `${t.trackedName} ${verb} the server.`;
	}

	// The bot went 24h without a teammate online and released this server —
	// nothing to do here (poll() gates on rustbot.hibernating each tick). Wake:
	// resolve the server if the bot BOOTED hibernated (start() skipped it), and
	// re-seed silently — the hibernation gap's joins/leaves are history, not
	// news, so announcing them now would be a burst of stale transitions.
	resumeFromHibernation() {
		if (this.stopped) return;
		this.stateSeeded = false;
		(async () => {
			if (!this.serverResolved || !this.bmServerId) await this.resolveServer();
			await this.poll(); // seed pass (silent), so the NEXT poll announces real transitions
		})().catch((err) => {
			this.log.info("resume from hibernation failed:", err.message);
		});
	}

	// One roster read per pass. Skipped while BM is backing off, while the bot is
	// hibernating (no teammate online for 24h — the whole server is released), and
	// while the game socket is down (announcements would be lost; transitions
	// announce after reconnect). The same read feeds the GroupTracker's online
	// flags — groups never poll on their own, so a bot with only map groups still
	// costs one roster read per pass (and a hibernating bot costs none).
	async poll() {
		if (this.stopped) return;
		if (this.rustbot.hibernating) return;
		const groupTracker = this.rustbot.groupTracker || null;
		const groupMembers = groupTracker ? groupTracker.memberCount() : 0;
		if (this.tracked.size === 0 && groupMembers === 0) return;
		if (this.bmBlocked()) return;
		if (!this.bmServerId) {
			// Boot race: if the gateway was still coming up when resolveServer()
			// first ran, this used to latch unresolved and no-op every poll until
			// a user typed a command. Re-attempt resolution on a slow cadence
			// instead — only while something is actually tracked (checked above),
			// so an untracked bot spends nothing.
			const now = Date.now();
			if (now < this.nextResolveAt) return;
			this.nextResolveAt = now + RESOLVE_RETRY_MS;
			await this.resolveServer();
			if (!this.bmServerId) return;
		}
		const rp = this.rustbot.rustplus;
		if (!rp || !rp.websocket || !rp.isConnected()) return;

		const onlineMap = await this.fetchOnlineMap();
		if (!onlineMap) return; // API/shape trouble; don't fabricate transitions

		// Group flags update on every read, including seed passes — the group
		// side has no announcements, so stale-transition suppression is moot there.
		if (groupTracker) groupTracker.applyRoster(onlineMap);

		if (!this.stateSeeded) {
			// First real read after a gap (start during an outage, ban lift): adopt the
			// states silently — announcing them would be a burst of stale transitions.
			for (const [id, info] of this.tracked) {
				const key = String(id);
				info.online = onlineMap.has(key);
				if (info.online && onlineMap.get(key)) info.lastName = onlineMap.get(key);
				if (info.online) info.lastSeenAt = Date.now();
			}
			this.stateSeeded = true;
			return;
		}

		const transitions = diffOnlineNamed(this.tracked, onlineMap);
		// Anyone in the roster right now was seen right now — the "seen Xm ago"
		// source for the dashboard row and !online (in-memory, like the groups').
		const now = Date.now();
		for (const info of this.tracked.values()) {
			if (info.online) info.lastSeenAt = now;
		}
		for (const t of transitions) {
			this.reply(this.formatTransition(t));
		}
	}

	// Union of the flat !track list and every map-group member, deduped by BM
	// id — the whole "tracked on this server" set the dashboard panel shows.
	// [{ id, name, trackedName, online, lastSeenAt, groups: [groupName] }]
	allTrackedStatuses() {
		const byId = new Map();
		for (const [id, info] of this.tracked) {
			const key = String(id);
			byId.set(key, {
				id: key,
				name: info.lastName || info.trackedName || key,
				trackedName: info.trackedName || "",
				online: !!info.online,
				lastSeenAt: info.lastSeenAt || null,
				groups: [],
			});
		}
		const gt = this.rustbot.groupTracker;
		if (gt && gt.groups) {
			gt.groups.forEach((g, groupName) => {
				g.members.forEach((m, id) => {
					const key = String(id);
					const known = byId.get(key);
					if (known) {
						known.groups.push(groupName);
						if (!known.lastSeenAt && m.lastSeenAt) known.lastSeenAt = m.lastSeenAt;
					} else {
						byId.set(key, {
							id: key,
							name: m.name || key,
							trackedName: m.name || key,
							online: !!m.online,
							lastSeenAt: m.lastSeenAt || null,
							groups: [groupName],
						});
					}
				});
			});
		}
		return [...byId.values()];
	}

	// Same tiers as matchRosterName, but over tracked entries (both the fresh
	// roster name and the label from track time count): exact id, then
	// case-SENSITIVE exact, case-insensitive exact, substring.
	_matchTracked(entries, query) {
		const raw = String(query == null ? "" : query).trim();
		const q = raw.toLowerCase();
		if (!q) return [];
		const byId = entries.filter((e) => e.id === raw);
		if (byId.length) return byId;
		const names = (e) => [e.name, e.trackedName].filter(Boolean);
		const exactCase = entries.filter((e) => names(e).some((n) => n === raw));
		if (exactCase.length) return exactCase;
		const exact = entries.filter((e) => names(e).some((n) => n.toLowerCase() === q));
		if (exact.length) return exact;
		return entries.filter((e) => names(e).some((n) => n.toLowerCase().includes(q)));
	}

	// !online [name] — is a tracked player on the server right now? Covers the
	// flat !track list AND every map-group member. Freshens through poll()
	// first (one cache-first roster read; poll() itself announces any
	// join/leave it discovers, so nothing gets swallowed here), then answers
	// from state — a blocked gateway just means the answer is the last poll's.
	async onlineStatus(arg) {
		try {
			await this.poll();
		} catch (err) {
			this.log.info("!online refresh failed:", err.message);
		}
		const entries = this.allTrackedStatuses();
		if (entries.length === 0) {
			this.reply("Not tracking anyone. !track [name] or !tgadd puts someone on the list.");
			return;
		}
		const q = (arg || "").trim();
		if (!q) {
			const on = entries.filter((e) => e.online);
			if (on.length === 0) {
				this.reply(`Nobody tracked is online right now (${entries.length} tracked).`);
				return;
			}
			const line = (e) => (e.groups.length ? `${e.name} (${e.groups.join(",")})` : e.name);
			this.reply(
				`Online now: ${on.map(line).join(", ")} - ${on.length} of ${entries.length} tracked.`,
			);
			return;
		}
		const matches = this._matchTracked(entries, q);
		if (matches.length === 0) {
			this.reply(`"${arg}" isn't tracked. !track [name] adds them, !tracklist and !tgroups show who is.`);
			return;
		}
		if (matches.length === 1) {
			const e = matches[0];
			const where = e.groups.length ? ` (${e.groups.join(", ")})` : "";
			if (e.online) {
				this.reply(`${e.name}${where} is ONLINE right now.`);
			} else {
				const seen = e.lastSeenAt
					? `last seen ${formatDuration(Date.now() - e.lastSeenAt)} ago`
					: "not seen online yet";
				this.reply(`${e.name}${where} is offline - ${seen}.`);
			}
			return;
		}
		const line = (e) => `${e.name} [${e.online ? "on" : "off"}]`;
		this.reply(
			`${matches.length} tracked players match: ${matches.slice(0, 6).map(line).join(", ")}`,
			`${matches.length} tracked players match:\n${matches.map(line).join("\n")}`,
		);
	}
}

module.exports = PlayerTracker;
