const axios = require("axios");
const { wipeMessage } = require("../rustplus/timeFormat.js");
const {
	serializeTracked,
	deserializeTracked,
} = require("../rustplus/trackedPlayersStore.js");
const { searchTerm, pickMatch } = require("./playerMatch.js");

// Player join/leave tracking via the BattleMetrics API. One tracker per bot
// (one bot = one Rust server). We never track by name internally — every input
// is resolved to a stable BattleMetrics player id, then we poll that player's
// per-server online state and announce transitions in team chat.
//
// Limitations: BattleMetrics only has player data for servers that expose their
// player list (Facepunch official and some others hide it — those can't be
// tracked). Online state updates lag real life by ~1-2 min (BM's scrape
// cadence). The tracked list is persisted through the backend (per bot) and
// reloaded on start(), so it survives restarts/redeploys; online state itself is
// re-derived from BattleMetrics on load.

const BM_BASE = "https://api.battlemetrics.com";
const POLL_INTERVAL_MS = 60000;
// A name match who hasn't been seen on THIS server within this window is irrelevant for
// !track — you only track someone to catch them coming online, and they're not coming. Used
// to trim BM's name search (which returns anyone ever seen here under any past alias).
const RELEVANCE_DAYS = 30;
const RELEVANCE_MS = RELEVANCE_DAYS * 24 * 60 * 60 * 1000;
const STEAMID64_RE = /^7656119\d{10}$/;

class PlayerTracker {
	constructor(rustbot) {
		this.rustbot = rustbot;
		this.token = process.env.BATTLEMETRICS;
		this.bmServerId = null; // resolved BM server id for this bot's server
		this.serverResolved = false; // whether we've attempted resolution
		this.tracked = new Map(); // bmPlayerId(string) -> { name, online }
		this.interval = null;
	}

	bmHeaders() {
		return { Authorization: `Bearer ${this.token}` };
	}

	// Reply on both surfaces. `game` goes to in-game team chat (ASCII-sanitized by
	// RustPlusBot — servers drop non-ASCII chat with message_not_sent). `discord`
	// (defaults to `game`) is posted to the bound channel verbatim, so Unicode player
	// names render correctly there even when in-game shows them as "?". Discord can also
	// carry a longer variant (e.g. more candidates) than the cramped in-game line.
	reply(game, discord) {
		console.log("[tracker] reply:", game);
		this.rustbot.replyDual(
			game,
			discord === undefined ? game : discord,
			(resp) => {
				const err = resp && resp.response && resp.response.error;
				if (err) console.log("[tracker] chat send rejected:", JSON.stringify(err));
			},
		);
	}

	// Called from RustPlusBot.startUp(). Resolves the BM server id, reloads the
	// persisted tracked list, then polls.
	async start() {
		if (!this.token) {
			console.log("[tracker] no BATTLEMETRICS token set; tracking disabled");
			return;
		}
		await this.resolveServer();
		await this.load();
		if (this.interval) clearInterval(this.interval);
		this.interval = setInterval(() => this.poll(), POLL_INTERVAL_MS);
	}

	// Reload the persisted tracked list from the backend and seed current online state
	// so the next poll only announces genuine transitions. Best-effort: any failure
	// just leaves the list empty (tracking still works, it just didn't survive).
	async load() {
		try {
			const stored = await this.rustbot.botManager.getTrackedPlayers(
				this.rustbot.botId,
			);
			const entries = deserializeTracked(stored);
			for (const { id, name } of entries) {
				const online = (await this.isOnline(id)) === true;
				this.tracked.set(id, { name, online });
			}
			if (entries.length)
				console.log(
					`[tracker] reloaded ${entries.length} tracked player(s) from backend`,
				);
		} catch (err) {
			console.log("[tracker] failed to reload tracked players:", err.message);
		}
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
			console.log("[tracker] failed to persist tracked players:", err.message);
		}
	}

	stop() {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
	}

	// Find this bot's Rust server on BattleMetrics from its IP.
	async resolveServer() {
		this.serverResolved = true;
		const ip = this.rustbot.server;
		try {
			const { data } = await axios.get(`${BM_BASE}/servers`, {
				headers: this.bmHeaders(),
				params: {
					"filter[search]": ip,
					"filter[game]": "rust",
					"page[size]": 10,
				},
			});
			// search is fuzzy — keep only exact-IP matches, prefer one that's online
			const exact = (data.data || []).filter((s) => s.attributes.ip === ip);
			const pick = exact.find((s) => s.attributes.status === "online") || exact[0];
			if (pick) {
				this.bmServerId = pick.id;
				console.log(
					`[tracker] resolved BM server ${pick.id} (${pick.attributes.name}) for ${ip}`,
				);
			} else {
				console.log(
					`[tracker] no BattleMetrics server found for ${ip}; tracking unavailable`,
				);
			}
		} catch (err) {
			console.log("[tracker] server resolution failed:", err.message);
		}
	}

	// Resolve a user-typed argument to a single BM player.
	// -> { ok:true, id, name } | { ok:false, reason, candidates? }
	async resolvePlayer(arg) {
		const q = (arg || "").trim();
		if (!q) return { ok: false, reason: "empty" };

		// Steam ID64 -> identifier match (only works if our token can see this player).
		if (STEAMID64_RE.test(q)) return this.resolveBySteamId(q);

		// Plain number -> try as a BM player id directly, fall back to a name search.
		if (/^\d+$/.test(q)) {
			try {
				const { data } = await axios.get(`${BM_BASE}/players/${q}`, {
					headers: this.bmHeaders(),
				});
				return { ok: true, id: data.data.id, name: data.data.attributes.name };
			} catch (err) {
				if (err.response && err.response.status === 404)
					return this.resolveByName(q);
				return { ok: false, reason: "error" };
			}
		}

		return this.resolveByName(q);
	}

	// BattleMetrics only exposes Steam IDs (and matches them) for players whose data your
	// token's org owns (i.e. servers you administrate). For a public token this almost
	// always returns nothing — hence the explicit "unsupported" reason rather than a
	// misleading "not found".
	async resolveBySteamId(steamId) {
		try {
			const { data } = await axios.post(
				`${BM_BASE}/players/match`,
				{
					data: [
						{ type: "identifier", attributes: { type: "steamID", identifier: steamId } },
					],
				},
				{ headers: { ...this.bmHeaders(), "Content-Type": "application/json" } },
			);
			const hit = (data.data || [])[0];
			const pid =
				hit && hit.relationships && hit.relationships.player &&
				hit.relationships.player.data && hit.relationships.player.data.id;
			if (!pid) return { ok: false, reason: "steamid-unsupported" };
			try {
				const { data: pd } = await axios.get(`${BM_BASE}/players/${pid}`, {
					headers: this.bmHeaders(),
				});
				return { ok: true, id: pid, name: pd.data.attributes.name };
			} catch (err) {
				return { ok: true, id: pid, name: steamId };
			}
		} catch (err) {
			return { ok: false, reason: "steamid-unsupported" };
		}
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
		try {
			const params = { "filter[search]": term, "page[size]": 50 };
			if (this.bmServerId) params["filter[servers]"] = this.bmServerId;
			const { data } = await axios.get(`${BM_BASE}/players`, {
				headers: this.bmHeaders(),
				params,
			});
			return (data.data || []).map((p) => ({ id: p.id, name: p.attributes.name }));
		} catch (err) {
			return null;
		}
	}

	async track(arg) {
		if (!this.token) {
			this.reply("Tracking disabled (no BattleMetrics token).");
			return;
		}
		if (!this.serverResolved) await this.resolveServer();
		if (!this.bmServerId) {
			this.reply(
				"This server isn't on BattleMetrics (or hides players) — can't track here.",
			);
			return;
		}

		const res = await this.resolvePlayer(arg);
		console.log(
			`[tracker] !track ${JSON.stringify(arg)} bmServerId=${this.bmServerId} ->`,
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
		if (!this.token) {
			this.reply("Wipe lookup disabled (no BattleMetrics token).");
			return;
		}
		if (!this.serverResolved) await this.resolveServer();
		if (!this.bmServerId) {
			this.reply("This server isn't on BattleMetrics — can't get wipe info.");
			return;
		}
		try {
			const { data } = await axios.get(`${BM_BASE}/servers/${this.bmServerId}`, {
				headers: this.bmHeaders(),
			});
			const details =
				(data.data && data.data.attributes && data.data.attributes.details) || {};
			this.reply(wipeMessage(details.rust_last_wipe, details.rust_next_wipe));
		} catch (err) {
			this.reply("BattleMetrics wipe lookup failed, try again.");
		}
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

	// This player's stats on THIS server from one BM call: { online, timePlayed (seconds,
	// lifetime on this server), lastSeen (epoch ms) }; null on API error. include=server
	// returns ALL the player's servers with per-server meta — we pick out ours. A player
	// with no record here comes back zeroed (treated as stale by resolveByName).
	async serverStat(bmId) {
		try {
			const { data } = await axios.get(`${BM_BASE}/players/${bmId}`, {
				headers: this.bmHeaders(),
				params: { include: "server" },
			});
			const srv = (data.included || []).find(
				(s) => s.type === "server" && s.id === this.bmServerId,
			);
			const meta = (srv && srv.meta) || {};
			return {
				online: !!meta.online,
				timePlayed: meta.timePlayed || 0,
				lastSeen: meta.lastSeen ? Date.parse(meta.lastSeen) : 0,
			};
		} catch (err) {
			return null;
		}
	}

	// True/false if the player currently shows online on THIS server; null on error.
	async isOnline(bmId) {
		const stat = await this.serverStat(bmId);
		return stat ? stat.online : null;
	}

	async poll() {
		if (!this.bmServerId || this.tracked.size === 0) return;
		for (const [id, info] of this.tracked) {
			const online = await this.isOnline(id);
			if (online === null) continue; // lookup failed; don't treat as a transition
			if (online !== info.online) {
				info.online = online;
				this.reply(
					`${info.name} ${online ? "joined" : "left"} the server.`,
				);
			}
		}
	}
}

module.exports = PlayerTracker;
