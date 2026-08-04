// Track groups from team chat: !tgnew / !tgadd / !tgremove / !tgdelete /
// !tgroups — the in-game half of the dashboard's "tracked teams" panel.
//
// Mixed into RustPlusBot.prototype. The state and every BattleMetrics lookup
// belong to GroupTracker (which reaches BM only through bm-gateway); these are
// the chat-facing wrappers around it: argument parsing, name resolution and the
// 128-char ASCII answers Rust chat will actually render.

const { parseGridRef } = require("./mapCoords.js");

module.exports = {
	// ---- Track groups (the dashboard's "tracked teams") from team chat. ----
	// GroupTracker owns the logic — these wrappers parse chat args and render
	// its status objects into chat, exactly like the web panel renders them.
	// Name-bearing replies go through playerTracker.reply (dual-surface, so
	// Unicode player names render on Discord).

	// Case-insensitive group lookup: groups are keyed by their exact grid name
	// ("F5"), but nobody owes the chat the right capitalization.
	resolveTrackGroupName(name) {
		const groups = this.groupTracker && this.groupTracker.groups;
		if (!groups) return null;
		if (groups.has(name)) return name;
		const q = String(name).toLowerCase();
		for (const key of groups.keys()) {
			if (key.toLowerCase() === q) return key;
		}
		return null;
	},

	// !tgnew [grid] — place a track group at a grid cell ("F5"), or, with no
	// argument, at the SENDER's current position (stand at the base you want
	// watched). The sender is matched against the team roster by name — a
	// Discord-issued !tgnew has no position and gets pointed at the grid form.
	createTrackGroup(args, sender) {
		const arg = (args || "").trim();
		let point = null;
		if (arg) {
			const mapSize = this.serverInfo && this.serverInfo.mapSize;
			point = parseGridRef(arg, mapSize);
			if (!point) {
				this.sendTeamMessage(
					`No grid cell "${arg}" on this map. Use !tgnew [grid] (like !tgnew F5), or bare !tgnew to use your own position.`,
				);
				return;
			}
		} else {
			const me =
				this.teamInfo && this.teamInfo.members && sender
					? this.teamInfo.members.find((m) => m.name === sender && m.isOnline)
					: null;
			if (!me || !(me.x || me.y)) {
				this.sendTeamMessage(
					"Can't read your position - use !tgnew [grid] instead (like !tgnew F5).",
				);
				return;
			}
			point = { x: me.x, y: me.y };
		}
		const res = this.groupTracker.addGroup(point.x, point.y);
		if (res.error === "no-map") {
			this.sendTeamMessage("Server info isn't loaded yet - try again in a moment.");
			return;
		}
		if (res.error === "too-many") {
			this.sendTeamMessage(
				`Track group limit reached (${res.limit}). Delete one with !tgdelete [name] first.`,
			);
			return;
		}
		if (res.error) {
			this.sendTeamMessage("That spot is outside the map - can't place a group there.");
			return;
		}
		this.sendTeamMessage(
			`Track group ${res.name} created. Add players with !tgadd ${res.name} [name or BM id].`,
		);
	},

	// !tgadd <group> <name|id> — same tiered lookup the web panel uses
	// (online-roster name resolution; offline players only by BM id).
	async addTrackGroupMember(args) {
		const parts = (args || "").trim().split(/\s+/);
		const groupArg = parts.shift() || "";
		const query = parts.join(" ").trim();
		if (!groupArg || !query) {
			this.sendTeamMessage("Wrong syntax! Use !tgadd [group] [name or BM id]");
			return;
		}
		const group = this.resolveTrackGroupName(groupArg);
		if (!group) {
			this.sendTeamMessage(
				`No track group "${groupArg}". !tgnew creates one, !tgroups lists them.`,
			);
			return;
		}
		const res = await this.groupTracker.addMember(group, query);
		const reply = (game, discord) => this.playerTracker.reply(game, discord);
		switch (res.status) {
			case "added": {
				const m = res.member;
				reply(`Added ${m.name} (${m.bmId}) to ${group}, currently ${m.online ? "online" : "offline"}.`);
				break;
			}
			case "exists":
				reply(`${res.member.name} is already in ${group}.`);
				break;
			case "candidates": {
				const line = (c) => `${c.name} (${c.id})`;
				reply(
					`Multiple online players match - re-run with the id, !tgadd ${group} [id]: ${res.candidates.slice(0, 5).map(line).join(", ")}`,
					`Multiple online players match - re-run with the id (!tgadd ${group} [id]):\n${res.candidates.map(line).join("\n")}`,
				);
				break;
			}
			case "not-online":
				reply(
					`No online player matching "${query}". Offline players go by BM id: !tgadd ${group} [id].`,
				);
				break;
			case "group-full":
				reply(
					`${group} is full (${res.limit} players). Remove someone with !tgremove ${group} [name] first.`,
				);
				break;
			case "not-found":
				reply(`No BattleMetrics player with id ${query}.`);
				break;
			case "blocked":
				reply(res.detail || this.playerTracker.blockedReplyText());
				break;
			case "no-bm-server":
				reply("This server isn't on BattleMetrics (or hides players) - can't track here.");
				break;
			default:
				reply("BattleMetrics lookup failed, try again.");
		}
	},

	// !tgremove <group> <name|id> — exact id/name first, then substring.
	removeTrackGroupMember(args) {
		const parts = (args || "").trim().split(/\s+/);
		const groupArg = parts.shift() || "";
		const query = parts.join(" ").trim();
		if (!groupArg || !query) {
			this.sendTeamMessage("Wrong syntax! Use !tgremove [group] [name or BM id]");
			return;
		}
		const group = this.resolveTrackGroupName(groupArg);
		if (!group) {
			this.sendTeamMessage(
				`No track group "${groupArg}". !tgroups lists the existing ones.`,
			);
			return;
		}
		const members = this.groupTracker.groups.get(group).members;
		const q = query.toLowerCase();
		let found = null;
		for (const [id, m] of members) {
			if (id === query || String(m.name || "").toLowerCase() === q) {
				found = { id, name: m.name };
				break;
			}
			if (!found && String(m.name || "").toLowerCase().includes(q)) {
				found = { id, name: m.name };
			}
		}
		if (!found) {
			this.playerTracker.reply(`Nobody matching "${query}" in ${group}.`);
			return;
		}
		this.groupTracker.removeMember(group, found.id);
		this.playerTracker.reply(`Removed ${found.name || found.id} from ${group}.`);
	},

	// !tgdelete <group> — members stay tracked nowhere (the group WAS their
	// tracking); the flat !track list is untouched.
	deleteTrackGroup(args) {
		const name = (args || "").trim();
		if (!name) {
			this.sendTeamMessage("Wrong syntax! Use !tgdelete [group]");
			return;
		}
		const group = this.resolveTrackGroupName(name);
		if (!group || !this.groupTracker.deleteGroup(group)) {
			this.sendTeamMessage(`No track group "${name}".`);
			return;
		}
		this.sendTeamMessage(`Track group ${group} deleted.`);
	},

	// !tgroups — every track group with its online count, online names listed.
	listTrackGroups() {
		const groups = this.groupTracker && this.groupTracker.groups;
		if (!groups || groups.size === 0) {
			this.sendTeamMessage(
				"No track groups. !tgnew [grid] places one (or + Group on the web map).",
			);
			return;
		}
		const lines = [];
		groups.forEach((g, name) => {
			const members = [...g.members.values()];
			const on = members.filter((m) => m.online);
			let part = `${name} ${on.length}/${members.length} on`;
			if (on.length) part += ` (${on.map((m) => m.name).join(", ")})`;
			lines.push(part);
		});
		this.playerTracker.reply(lines.join(" | "), lines.join("\n"));
	},

	// Hand team lead to another teammate. Rust only lets the current leader
	// promote, and the request goes out under the bot's identity — so this only
	// works while the bot itself is the team leader.
};
