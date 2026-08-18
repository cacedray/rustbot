// Who may run which !command (friends & command roles).
//
// Pure on purpose: the resolver answers from an identity ({steamId, discordId,
// origin}) plus an auth snapshot (the owner's standing lists + this bot's
// per-wipe grants) and touches nothing else, so every rule here is unit-tested
// without a socket. The bot-side state that feeds it lives on RustPlusBot.auth
// (seeded from /bots/start, updated by grant commands and backend pushes).
//
// The gate applies to IN-GAME senders only. Discord ordinary commands stay
// gated by channel membership (whoever may post in a bound channel may
// command — a deliberate product choice), and web chat is behind the
// dashboard's own canInput ACL. GRANT commands are identity-checked on every
// surface: in-game by steamId, Discord by the author's linked discordId, and
// web chat refuses them outright.

// What a Guest (anyone in team chat with no standing) may still run.
const GUEST_COMMANDS = new Set(["!pop", "!time", "!wipe", "!help"]);

// Owner-only grants: edit the owner's cross-wipe standing list, or flip the
// whole gate for this wipe.
const OWNER_GRANTS = new Set([
	"!trust",
	"!untrust",
	"!admin",
	"!unadmin",
	// Hidden aliases; same gate as !admin / !unadmin.
	"!officer",
	"!unofficer",
	"!bypassauth",
	"!unbypassauth",
]);

// Owner-or-officer grants: per-wipe auth on this bot only.
const OFFICER_GRANTS = new Set(["!auth", "!unauth"]);

const GRANT_COMMANDS = new Set([...OWNER_GRANTS, ...OFFICER_GRANTS]);

// Normalise the auth snapshot: absent fields read as empty, and list-ish
// fields accept arrays or Sets so callers can hand in whatever they hold.
function normalizeAuth(auth) {
	const a = auth || {};
	const asSet = (v) => (v instanceof Set ? v : new Set(v || []));
	return {
		playerId: a.playerId != null ? String(a.playerId) : null,
		ownerSteamId: a.ownerSteamId != null ? String(a.ownerSteamId) : null,
		ownerDiscordId: a.ownerDiscordId != null ? String(a.ownerDiscordId) : null,
		trustedSteamIds: asSet(a.trustedSteamIds),
		officerSteamIds: asSet(a.officerSteamIds),
		officerDiscordIds: asSet(a.officerDiscordIds),
		wipeAuthSteamIds: asSet(a.wipeAuthSteamIds),
		authBypassed: !!a.authBypassed,
	};
}

/**
 * The sender's effective role, first match wins:
 * owner (paired account / dashboard owner, or the owner's linked Discord id)
 * > officer (standing) > member (standing trust, wipe-auth on this bot, or
 * auth bypass) > guest. A sender with no identity at all is a guest.
 */
function resolveRole(identity, auth) {
	const id = identity || {};
	const a = normalizeAuth(auth);
	const steamId = id.steamId != null ? String(id.steamId) : null;
	const discordId = id.discordId != null ? String(id.discordId) : null;

	if (steamId && (steamId === a.playerId || steamId === a.ownerSteamId)) {
		return "owner";
	}
	if (discordId && a.ownerDiscordId && discordId === a.ownerDiscordId) {
		return "owner";
	}
	if (steamId && a.officerSteamIds.has(steamId)) return "officer";
	if (discordId && a.officerDiscordIds.has(discordId)) return "officer";
	if (steamId && a.trustedSteamIds.has(steamId)) return "member";
	if (steamId && a.wipeAuthSteamIds.has(steamId)) return "member";
	if (steamId && a.authBypassed) return "member";
	return "guest";
}

/**
 * May this sender run this command? -> { allowed, reply? }
 *
 * reply is the refusal line for team chat (ASCII, under 128 chars). A refusal
 * without a reply is dropped silently. Callers throttle the replies — a spammed
 * refused command must not become a chat-send amplifier.
 */
function gateCommand(baseCommand, identity, auth) {
	const id = identity || {};
	const origin = id.origin || (id.steamId ? "game" : id.discordId ? "discord" : "web");
	const role = resolveRole(id, auth);

	if (GRANT_COMMANDS.has(baseCommand)) {
		// Grants are identity-gated on EVERY surface. Web chat has no Steam or
		// Discord identity to check, so it can never grant.
		if (origin === "web") {
			return { allowed: false, reply: "Grant commands work from team chat or Discord only." };
		}
		if (OWNER_GRANTS.has(baseCommand)) {
			if (role === "owner") return { allowed: true };
			if (origin === "discord") return { allowed: false, reply: "Not the owner." };
			if (
				role === "officer" &&
				(baseCommand === "!trust" || baseCommand === "!admin" || baseCommand === "!officer")
			) {
				return { allowed: false, reply: "Only the owner can trust. Use !auth for this wipe." };
			}
			return { allowed: false, reply: "Only the owner can do that." };
		}
		// !auth / !unauth
		if (role === "owner" || role === "officer") return { allowed: true };
		if (origin === "discord") return { allowed: false, reply: "Not an admin." };
		return { allowed: false, reply: "Only the owner or an admin can auth. Ask them." };
	}

	// Ordinary commands: only in-game senders are role-gated. Discord's gate is
	// channel membership, web's is the dashboard ACL, and an identity-less
	// caller (older paths, tests) stays ungated like before this gate existed.
	if (origin !== "game") return { allowed: true };
	if (role !== "guest") return { allowed: true };
	if (GUEST_COMMANDS.has(baseCommand)) return { allowed: true };
	return {
		allowed: false,
		reply: "That command needs trust. Ask the owner or an admin.",
	};
}

/**
 * Which of `allNames` belong in this sender's !help. Guests see only their
 * four; everyone else sees the ordinary roster; grant commands appear only
 * for senders who could actually run them.
 */
function helpCommands(allNames, identity, auth) {
	const role = resolveRole(identity, auth);
	const id = identity || {};
	const origin = id.origin || (id.steamId ? "game" : id.discordId ? "discord" : "web");
	return allNames.filter((name) => {
		if (GRANT_COMMANDS.has(name)) {
			return gateCommand(name, identity, auth).allowed;
		}
		if (origin === "game" && role === "guest") return GUEST_COMMANDS.has(name);
		return true;
	});
}

module.exports = {
	GUEST_COMMANDS,
	OWNER_GRANTS,
	OFFICER_GRANTS,
	GRANT_COMMANDS,
	resolveRole,
	gateCommand,
	helpCommands,
};
