// The grant commands: !trust / !untrust / !admin / !unadmin (the owner's
// cross-wipe standing list; !officer / !unofficer still dispatch as aliases),
// !auth / !unauth (this bot's per-wipe list) and !bypassauth / !unbypassauth
// (this bot's per-wipe gate switch).
//
// Mixed into RustPlusBot.prototype. WHO may run each of these was already
// decided by the role gate in RustCommandHandler.dispatch (commandAuth.js) —
// these handlers only parse the name, match it against the live team roster
// and apply + persist the change. Applying happens in memory FIRST, so a
// grant works immediately even while the backend is down; the persist is
// best-effort (tryBool contract), and the backend re-asserts the doc's state
// on the next /bots/start and on every authState push, the same way the
// !teamtimes toggle survives.

// Match a typed name against the CURRENT team roster, exactly-one or refuse.
// Exact (case-insensitive) matches outrank substring matches, and two matches
// at the same rank are ambiguous rather than first-wins — a grant must never
// land on the wrong person because two names share a prefix.
function matchTeammate(members, query) {
	const q = String(query || "").trim().toLowerCase();
	if (!q) return { error: "empty" };
	const exact = members.filter((m) => m.name.toLowerCase() === q);
	if (exact.length === 1) return { member: exact[0] };
	if (exact.length > 1) return { error: "ambiguous" };
	const partial = members.filter((m) => m.name.toLowerCase().includes(q));
	if (partial.length === 1) return { member: partial[0] };
	if (partial.length > 1) return { error: "ambiguous" };
	return { error: "missing" };
}

module.exports = {
	// Resolve `<name>` to one current teammate or answer why not. Shared by all
	// four name-taking grant commands; null means "already replied, stop".
	resolveGrantTarget(args, usage) {
		const query = String(args || "").trim();
		if (!query) {
			this.sendTeamMessage(usage);
			return null;
		}
		const members = (this.teamInfo && this.teamInfo.members) || null;
		if (!members) {
			this.sendTeamMessage("Couldn't read team info, try again.");
			return null;
		}
		const { member, error } = matchTeammate(members, query);
		if (error === "ambiguous") {
			this.sendTeamMessage(
				'More than one teammate matches "' + query + '". Type the exact name.',
			);
			return null;
		}
		if (!member) {
			this.sendTeamMessage('Player "' + query + '" is not in the team.');
			return null;
		}
		const steamId = String(member.steamId);
		if (
			steamId === String(this.playerId) ||
			(this.auth.ownerSteamId && steamId === this.auth.ownerSteamId)
		) {
			this.sendTeamMessage(member.name + " is the owner and already has full access.");
			return null;
		}
		return { steamId, name: member.name };
	},

	// !trust <name> / !untrust <name> — the owner's standing list, cross-wipe,
	// every bot they run. Untrust drops the officer flag too (the standing list
	// is one list with two levels, not two lists).
	trustCommand(args, grant) {
		const target = this.resolveGrantTarget(
			args,
			grant ? "Wrong syntax! Use !trust <teammate name>" : "Wrong syntax! Use !untrust <teammate name>",
		);
		if (!target) return;
		const { steamId, name } = target;
		const a = this.auth;
		if (grant) {
			if (a.trustedSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " is already trusted.");
				return;
			}
			a.trustedSteamIds.add(steamId);
			this.botManager.pushStandingChange(this.botId, "trust", steamId, name);
			this.sendTeamMessage(
				"Trusted " + name + ". They can use bot commands on every server you run.",
			);
		} else {
			if (!a.trustedSteamIds.has(steamId) && !a.officerSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " was not trusted.");
				return;
			}
			a.trustedSteamIds.delete(steamId);
			a.officerSteamIds.delete(steamId);
			this.botManager.pushStandingChange(this.botId, "untrust", steamId);
			this.sendTeamMessage(name + " is no longer trusted.");
		}
	},

	// !admin <name> / !unadmin <name> — the officer flag on the same standing
	// list (chat says admin; the wire stays officer). Promoting implies trust;
	// demoting leaves them trusted. !officer / !unofficer hit this too.
	officerCommand(args, grant) {
		const target = this.resolveGrantTarget(
			args,
			grant ? "Wrong syntax! Use !admin <teammate name>" : "Wrong syntax! Use !unadmin <teammate name>",
		);
		if (!target) return;
		const { steamId, name } = target;
		const a = this.auth;
		if (grant) {
			if (a.officerSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " is already an admin.");
				return;
			}
			a.officerSteamIds.add(steamId);
			a.trustedSteamIds.add(steamId);
			this.botManager.pushStandingChange(this.botId, "officer", steamId, name);
			this.sendTeamMessage(
				name + " is now an admin. They can !auth teammates on your servers.",
			);
		} else {
			if (!a.officerSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " is not an admin.");
				return;
			}
			a.officerSteamIds.delete(steamId);
			this.botManager.pushStandingChange(this.botId, "unofficer", steamId);
			this.sendTeamMessage(name + " is no longer an admin (still trusted).");
		}
	},

	// !auth <name> / !unauth <name> — Member until the map wipes, this bot
	// only. Never touches the standing list; the wipe pass clears it with the
	// devices (see checkWipe).
	wipeAuthCommand(args, grant) {
		const target = this.resolveGrantTarget(
			args,
			grant ? "Wrong syntax! Use !auth <teammate name>" : "Wrong syntax! Use !unauth <teammate name>",
		);
		if (!target) return;
		const { steamId, name } = target;
		const a = this.auth;
		if (grant) {
			if (a.trustedSteamIds.has(steamId) || a.officerSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " is already trusted - no wipe auth needed.");
				return;
			}
			if (a.wipeAuthSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " is already authed this wipe.");
				return;
			}
			a.wipeAuthSteamIds.add(steamId);
			this.botManager.saveWipeAuth(this.botId, [...a.wipeAuthSteamIds]);
			this.sendTeamMessage(name + " can use bot commands until wipe. !unauth to revoke.");
		} else {
			if (!a.wipeAuthSteamIds.has(steamId)) {
				this.sendTeamMessage(name + " was not authed.");
				return;
			}
			a.wipeAuthSteamIds.delete(steamId);
			this.botManager.saveWipeAuth(this.botId, [...a.wipeAuthSteamIds]);
			this.sendTeamMessage(name + " is no longer authed.");
		}
	},

	// !bypassauth / !unbypassauth — everyone in team chat is a Member on this
	// bot until wipe. The grant commands stay identity-gated while it is on.
	bypassAuthCommand(enabled) {
		const a = this.auth;
		if (a.authBypassed === !!enabled) {
			this.sendTeamMessage(
				enabled ? "Auth bypass is already on." : "Auth bypass is already off.",
			);
			return;
		}
		a.authBypassed = !!enabled;
		this.botManager.saveAuthBypassed(this.botId, a.authBypassed);
		this.sendTeamMessage(
			enabled
				? "Auth bypass ON - everyone in team chat can use commands until wipe. !unbypassauth to turn off."
				: "Auth bypass OFF - the trust gate is back on.",
		);
	},

	// Apply an auth-state push (the /bots/start payload or a live /bots/authState
	// POST from the backend). Merge-by-presence: only the fields the payload
	// carries change, so a wipe-auth-only push can't blank the standing lists.
	applyAuthState(state) {
		if (!state) return;
		const a = this.auth;
		const asSet = (v) => new Set((v || []).map(String));
		if (state.ownerSteamId !== undefined) {
			a.ownerSteamId = state.ownerSteamId ? String(state.ownerSteamId) : null;
		}
		if (state.ownerDiscordId !== undefined) {
			a.ownerDiscordId = state.ownerDiscordId ? String(state.ownerDiscordId) : null;
		}
		if (state.trustedSteamIds !== undefined) a.trustedSteamIds = asSet(state.trustedSteamIds);
		if (state.officerSteamIds !== undefined) a.officerSteamIds = asSet(state.officerSteamIds);
		if (state.officerDiscordIds !== undefined) a.officerDiscordIds = asSet(state.officerDiscordIds);
		if (state.wipeAuthSteamIds !== undefined) a.wipeAuthSteamIds = asSet(state.wipeAuthSteamIds);
		if (state.authBypassed !== undefined) a.authBypassed = !!state.authBypassed;
	},
};
