const { makeLog } = require("../util/log.js");
const { gridRef } = require("../rustplus/mapCoords.js");
const { matchRosterName } = require("./bmPoll.js");
const {
	serializeGroups,
	deserializeGroups,
} = require("./trackedGroupsStore.js");

// Map-placed player groups for the live dashboard: a world position (named
// after its grid cell, e.g. "F5") plus BattleMetrics members whose online
// state rides the tracker's roster poll. One GroupTracker per bot. Driven
// from the web panel AND the !tg* chat commands (RustPlusBot wraps these
// methods and renders the status objects into chat) — this class itself
// never chats, and the roster poll never announces group transitions.
//
// BM budget rules (the whole reason this class leans on PlayerTracker):
//  - NO poll of its own. PlayerTracker.poll() calls applyRoster() after its
//    one roster read per 2 minutes — groups add zero standing BM calls.
//  - addMember() costs at most ONE upstream call, and only for an OFFLINE id
//    (GET /players/{id}, name fetch). Name adds are online-roster-only — an
//    online target resolves against the (usually cache-warm) roster for free,
//    an offline name is refused (add by id instead).
// Every BM call goes through the tracker's bmGet(), i.e. through bm-gateway —
// this process never talks to BattleMetrics directly.
class GroupTracker {
	// Ceilings on per-bot persisted state. Every mutation re-serialises the whole
	// group map and POSTs it, so unbounded growth is quadratic write
	// amplification into one Mongo document with a hard 16 MB limit — and in-game
	// chat, where anyone in the team can type, is one of the two ways in.
	static MAX_GROUPS = 20;
	static MAX_MEMBERS = 50;

	constructor(rustbot) {
		this.rustbot = rustbot;
		this.log = makeLog("groups").child(rustbot.botId);
		// name -> { x, y, members: Map<bmId, { name, online }> }
		this.groups = new Map();
		this.stopped = false;
		this.reloadTimer = null;
	}

	// The PlayerTracker owns the gateway client, the BM server id and the
	// block-window state; groups borrow all of it.
	get tracker() {
		return this.rustbot.playerTracker;
	}

	memberCount() {
		let n = 0;
		this.groups.forEach((g) => {
			n += g.members.size;
		});
		return n;
	}

	// Called from RustPlusBot.startUp() (after playerTracker.start(), so the
	// server id is usually resolved and the roster cache warm).
	async start() {
		if (this.stopped) return;
		await this.load();
		if (this.stopped) return;
		// Seed online flags with one (cache-warm) roster read; if BM is
		// unavailable the next tracker poll seeds within 2 minutes.
		if (this.memberCount() > 0 && this.tracker && this.tracker.bmServerId) {
			const roster = await this.tracker.fetchOnlineMap();
			if (roster) this.applyRoster(roster);
		}
	}

	// Reload persisted groups from the backend. Same backend-token-race retry
	// idiom as PlayerTracker.load — a container start pushes this bot before
	// our backend login landed.
	async load(attempt = 0) {
		try {
			const stored = await this.rustbot.botManager.getTrackedGroups(
				this.rustbot.botId,
			);
			if (stored === undefined) {
				// Same never-give-up policy as PlayerTracker.load: a longer backend
				// outage must degrade to "loads late", not "empty for the process
				// lifetime + the next persist() wipes the stored copy".
				if (attempt < 5) {
					this.reloadTimer = setTimeout(() => this.load(attempt + 1), 20000);
				} else {
					this.log.warn("group reload still failing - next attempt in 5min");
					this.reloadTimer = setTimeout(() => this.load(attempt + 1), 5 * 60 * 1000);
				}
				return;
			}
			const entries = deserializeGroups(stored);
			for (const e of entries) {
				// A late reload must not clobber groups created/edited meanwhile.
				if (this.groups.has(e.name)) continue;
				const members = new Map();
				for (const m of e.members) {
					members.set(m.id, { name: m.name || m.id, online: false });
				}
				this.groups.set(e.name, { x: e.x, y: e.y, members });
			}
			if (entries.length) {
				this.log.info(`reloaded ${entries.length} map group(s) from backend`);
			}
		} catch (err) {
			this.log.info("failed to reload map groups:", err.message);
		}
	}

	stop() {
		this.stopped = true;
		if (this.reloadTimer) {
			clearTimeout(this.reloadTimer);
			this.reloadTimer = null;
		}
	}

	// See PlayerTracker.resume(): stop() is terminal, and the pairing latch is
	// the one caller that means "pause".
	resume() {
		this.stopped = false;
	}

	// Full-set replace, fire-and-forget (trackedPlayers contract).
	persist() {
		try {
			this.rustbot.botManager.saveTrackedGroups(
				this.rustbot.botId,
				serializeGroups(this.groups),
			);
		} catch (err) {
			this.log.info("failed to persist map groups:", err.message);
		}
	}

	// Called from PlayerTracker.poll() after every successful roster read.
	// Pure flag/name refresh — NO chat output ever (dashboard-only feature).
	applyRoster(onlineMap) {
		if (!onlineMap) return;
		const now = Date.now();
		this.groups.forEach((g) => {
			g.members.forEach((info, id) => {
				info.online = onlineMap.has(id);
				const fresh = info.online ? onlineMap.get(id) : "";
				if (fresh) info.name = fresh;
				// "seen 2m ago" for a group with nobody on. In-memory only: it
				// starts unknown after a restart and fills in from the polls
				// (the dashboard just omits the line until then), which beats
				// persisting a timestamp through the backend for a hint.
				if (info.online) info.lastSeenAt = now;
			});
		});
	}

	// Map wipe: positions and grid names belong to the old map (same rationale
	// as the tracked-player reset). Returns how many groups were dropped.
	clearAllForWipe() {
		const count = this.groups.size;
		if (count === 0) return 0;
		this.groups.clear();
		this.persist();
		return count;
	}

	// Place a group at a world point. Named after its grid cell ("F5"); a
	// second group in the same cell gets "F5-2". Placements outside the
	// playable square are rejected — grid names are meaningless there.
	addGroup(x, y) {
		const wx = Number(x);
		const wy = Number(y);
		const info = this.rustbot.serverInfo;
		const mapSize = info && info.mapSize;
		if (!mapSize) return { error: "no-map" };
		// Anyone in team chat can type !tgnew, and every group is persisted by
		// re-serialising the WHOLE map and POSTing it: the n-th command ships n
		// groups, so a loop is quadratic write amplification into a document
		// that eventually hits Mongo's 16 MB ceiling and takes all of that bot's
		// persistence with it. Also rides the 2s dashboard push. Twenty is well
		// past what a team uses and nowhere near what hurts.
		if (this.groups.size >= GroupTracker.MAX_GROUPS) {
			return { error: "too-many", limit: GroupTracker.MAX_GROUPS };
		}
		if (!Number.isFinite(wx) || !Number.isFinite(wy)) return { error: "bad-point" };
		if (wx <= 0 || wy <= 0 || wx >= mapSize || wy >= mapSize) {
			return { error: "out-of-bounds" };
		}
		const base = gridRef(wx, wy, mapSize);
		let name = base;
		for (let i = 2; this.groups.has(name); i++) name = `${base}-${i}`;
		this.groups.set(name, { x: wx, y: wy, members: new Map() });
		this.persist();
		this.log.info(`group ${name} placed at ${Math.round(wx)},${Math.round(wy)}`);
		return { name };
	}

	deleteGroup(name) {
		if (!this.groups.delete(name)) return false;
		this.persist();
		return true;
	}

	removeMember(name, bmId) {
		const g = this.groups.get(name);
		if (!g || !g.members.delete(String(bmId))) return false;
		this.persist();
		return true;
	}

	// Add a member by BM id or name. Tiered to keep the worst case at ONE
	// upstream call (see class comment). Answers a status object the web
	// panel renders directly:
	//   { status: "added", member } | { status: "exists", member }
	//   { status: "candidates", candidates: [{ id, name }] } (caller re-adds by id)
	//   { status: "not-online" }  — name typed but nobody online matches it
	//   { status: "not-found" | "failed" | "blocked" | "no-bm-server" | "no-group",
	//     detail? }
	async addMember(groupName, query) {
		const g = this.groups.get(groupName);
		if (!g) return { status: "no-group" };
		const t = this.tracker;
		if (!t || !t.gatewayUrl) return { status: "no-bm-server" };
		// Silent variant of ensureServer() — that one replies into TEAM CHAT,
		// which a web click must never do.
		if (!t.bmServerId) await t.resolveServer();
		if (!t.bmServerId) {
			return t.bmBlocked()
				? { status: "blocked", detail: t.blockedReplyText() }
				: { status: "no-bm-server" };
		}

		const q = String(query == null ? "" : query).trim();
		if (!q) return { status: "not-found" };
		const isId = /^\d{1,20}$/.test(q);
		if (isId && g.members.has(q)) {
			return { status: "exists", member: this._member(g, q) };
		}

		// Roster first — free when the tracker's poll keeps the cache warm.
		const roster = await t.fetchOnlineMap();
		if (!roster && t.bmBlocked()) {
			return { status: "blocked", detail: t.blockedReplyText() };
		}

		if (isId) {
			if (roster && roster.has(q)) {
				return this._add(groupName, g, q, roster.get(q) || q, true);
			}
			// Offline id: one profile call, purely for the display name + validation.
			// bmGet can't tell a 404 from transport trouble (both null) — same
			// trade-off as !tracki: not blocked reads as "no such player".
			const data = await t.bmGet(`/v1/players/${q}`);
			if (!data || !data.data) {
				if (t.bmBlocked()) return { status: "blocked", detail: t.blockedReplyText() };
				return { status: "not-found" };
			}
			const nm = (data.data.attributes && data.data.attributes.name) || q;
			return this._add(groupName, g, q, nm, false);
		}

		// Name adds are ONLINE-ONLY by design (user call, 2026-07-21): the live
		// roster is the only name source — no BM search fallback, so an offline
		// player can only ever be added by id. 0 upstream calls when the
		// tracker's poll keeps the roster cache warm.
		if (!roster) return { status: "failed" }; // transport trouble (blocked handled above)
		const matches = matchRosterName(roster, q);
		if (matches.length === 0) return { status: "not-online" };
		if (matches.length > 1) {
			return { status: "candidates", candidates: matches.slice(0, 8) };
		}
		const { id, name } = matches[0];
		if (g.members.has(String(id))) {
			return { status: "exists", member: this._member(g, String(id)) };
		}
		return this._add(groupName, g, String(id), name, true);
	}

	_member(g, id) {
		const info = g.members.get(id);
		return { bmId: id, name: info ? info.name : id, online: !!(info && info.online) };
	}

	_add(groupName, g, id, name, online) {
		// Same unbounded-growth story as addGroup, one level down.
		if (g.members.size >= GroupTracker.MAX_MEMBERS) {
			return { status: "group-full", limit: GroupTracker.MAX_MEMBERS };
		}
		g.members.set(String(id), { name: String(name || id), online: !!online });
		this.persist();
		this.log.info(`group ${groupName}: added ${name} (${id})`);
		return { status: "added", member: this._member(g, String(id)) };
	}
}

module.exports = GroupTracker;
