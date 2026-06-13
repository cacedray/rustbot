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

	// Send a team-chat reply, logging the text and capturing any server-side
	// rejection. Routes through RustPlusBot.sendTeamMessage so the message is
	// ASCII-sanitized (servers drop non-ASCII chat with message_not_sent).
	reply(message) {
		console.log("[tracker] reply:", message);
		this.rustbot.sendTeamMessage(message, (resp) => {
			const err = resp && resp.response && resp.response.error;
			if (err) console.log("[tracker] chat send rejected:", JSON.stringify(err));
		});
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

	// Name search: seed BM with the most distinctive token (clan tags stripped), then rank
	// the candidates against the full query so "[IDF] perc" finds the real [IDF] perc.
	async resolveByName(q) {
		const candidates = await this.searchByName(searchTerm(q) || q);
		if (candidates === null) return { ok: false, reason: "error" };

		const match = pickMatch(candidates, q);
		if (match.type === "none") return { ok: false, reason: "notfound" };
		if (match.type === "one")
			return { ok: true, id: match.player.id, name: match.player.name };

		// Ambiguous: among the all-token matches, prefer whoever is online right now — if
		// exactly one is, that's almost certainly who you meant, so auto-track them.
		const strong = (match.strong && match.strong.length ? match.strong : match.candidates).slice(0, 8);
		const annotated = await Promise.all(
			strong.map(async (c) => ({ ...c, online: (await this.isOnline(c.id)) === true })),
		);
		const online = annotated.filter((c) => c.online);
		if (online.length === 1)
			return { ok: true, id: online[0].id, name: online[0].name };

		const list = annotated
			.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0))
			.map((c) => ({ id: c.id, name: c.name, online: c.online }));
		return { ok: false, reason: "ambiguous", candidates: list };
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
			else if (res.reason === "ambiguous") {
				const lines = res.candidates
					.slice(0, 5)
					.map((c) => `${c.name}${c.online ? " [online]" : ""} (id ${c.id})`)
					.join(", ");
				this.reply(`Multiple matches - re-run with an id: ${lines}`);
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

	// True/false if the player currently shows online on THIS server; null on error.
	async isOnline(bmId) {
		try {
			const { data } = await axios.get(`${BM_BASE}/players/${bmId}`, {
				headers: this.bmHeaders(),
				params: { include: "server" },
			});
			const srv = (data.included || []).find(
				(s) => s.type === "server" && s.id === this.bmServerId,
			);
			return !!(srv && srv.meta && srv.meta.online);
		} catch (err) {
			return null;
		}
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
