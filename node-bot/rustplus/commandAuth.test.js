const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	resolveRole,
	gateCommand,
	helpCommands,
	GUEST_COMMANDS,
} = require("./commandAuth.js");

// One realistic snapshot reused across the cases: the paired account and the
// dashboard owner differ (they can — the web Steam login is not the pairing),
// one standing officer, one standing trusted member, one wipe-auth.
const AUTH = {
	playerId: "76500000000000001",
	ownerSteamId: "76500000000000002",
	ownerDiscordId: "111",
	trustedSteamIds: ["76500000000000003"],
	officerSteamIds: ["76500000000000004"],
	officerDiscordIds: ["444"],
	wipeAuthSteamIds: ["76500000000000005"],
	authBypassed: false,
};

const game = (steamId) => ({ origin: "game", steamId });
const discord = (discordId) => ({ origin: "discord", discordId });

test("resolveRole walks the ladder first-match-wins", () => {
	assert.equal(resolveRole(game("76500000000000001"), AUTH), "owner"); // paired account
	assert.equal(resolveRole(game("76500000000000002"), AUTH), "owner"); // dashboard owner
	assert.equal(resolveRole(game("76500000000000004"), AUTH), "officer");
	assert.equal(resolveRole(game("76500000000000003"), AUTH), "member"); // standing trust
	assert.equal(resolveRole(game("76500000000000005"), AUTH), "member"); // wipe-auth
	assert.equal(resolveRole(game("76500000000000099"), AUTH), "guest");
	assert.equal(resolveRole(game(null), AUTH), "guest");
	assert.equal(resolveRole(null, AUTH), "guest");
	assert.equal(resolveRole(game("76500000000000099"), null), "guest");
});

test("auth bypass makes strangers members but never owners/officers", () => {
	const bypassed = { ...AUTH, authBypassed: true };
	assert.equal(resolveRole(game("76500000000000099"), bypassed), "member");
	// Bypass needs a steamId — Discord/web senders don't become members by it.
	assert.equal(resolveRole(discord("999"), bypassed), "guest");
});

test("discord ids resolve owner and officer", () => {
	assert.equal(resolveRole(discord("111"), AUTH), "owner");
	assert.equal(resolveRole(discord("444"), AUTH), "officer");
	assert.equal(resolveRole(discord("999"), AUTH), "guest");
});

test("guests get exactly pop/time/wipe/help in game", () => {
	for (const cmd of GUEST_COMMANDS) {
		assert.ok(gateCommand(cmd, game("nobody"), AUTH).allowed, cmd);
	}
	const refused = gateCommand("!toggle", game("nobody"), AUTH);
	assert.equal(refused.allowed, false);
	assert.equal(refused.reply, "That command needs trust. Ask the owner or an admin.");
	const track = gateCommand("!track", game("nobody"), AUTH);
	assert.equal(track.allowed, false);
	assert.equal(track.reply, refused.reply);
	// Members/officers/owner run ordinary commands.
	assert.ok(gateCommand("!toggle", game("76500000000000003"), AUTH).allowed);
	assert.ok(gateCommand("!toggle", game("76500000000000005"), AUTH).allowed);
	assert.ok(gateCommand("!toggle", game("76500000000000004"), AUTH).allowed);
	assert.ok(gateCommand("!toggle", game("76500000000000001"), AUTH).allowed);
});

test("bypass turns the ordinary gate off, but not the grant gate", () => {
	const bypassed = { ...AUTH, authBypassed: true };
	assert.ok(gateCommand("!toggle", game("nobody"), bypassed).allowed);
	assert.equal(gateCommand("!trust", game("nobody"), bypassed).allowed, false);
	assert.equal(gateCommand("!bypassauth", game("nobody"), bypassed).allowed, false);
});

test("discord and web ordinary commands are ungated", () => {
	assert.ok(gateCommand("!toggle", discord("999"), AUTH).allowed);
	assert.ok(gateCommand("!toggle", { origin: "web" }, AUTH).allowed);
	// Identity-less legacy callers too (old tests, older bridge).
	assert.ok(gateCommand("!toggle", null, AUTH).allowed);
});

test("owner grants: owner only, with the !auth redirect for officers", () => {
	assert.ok(gateCommand("!trust", game("76500000000000001"), AUTH).allowed);
	assert.ok(gateCommand("!admin", game("76500000000000001"), AUTH).allowed);
	assert.ok(gateCommand("!bypassauth", game("76500000000000002"), AUTH).allowed);
	const officerTry = gateCommand("!trust", game("76500000000000004"), AUTH);
	assert.equal(officerTry.allowed, false);
	assert.equal(officerTry.reply, "Only the owner can trust. Use !auth for this wipe.");
	const officerAdmin = gateCommand("!admin", game("76500000000000004"), AUTH);
	assert.equal(officerAdmin.allowed, false);
	assert.equal(officerAdmin.reply, "Only the owner can trust. Use !auth for this wipe.");
	const officerBypass = gateCommand("!bypassauth", game("76500000000000004"), AUTH);
	assert.equal(officerBypass.allowed, false);
	assert.equal(officerBypass.reply, "Only the owner can do that.");
	const memberTry = gateCommand("!trust", game("76500000000000003"), AUTH);
	assert.equal(memberTry.allowed, false);
});

test("!auth: owner or officer, refused for members and guests", () => {
	assert.ok(gateCommand("!auth", game("76500000000000001"), AUTH).allowed);
	assert.ok(gateCommand("!auth", game("76500000000000004"), AUTH).allowed);
	assert.equal(gateCommand("!auth", game("76500000000000003"), AUTH).allowed, false);
	assert.equal(gateCommand("!auth", game("nobody"), AUTH).allowed, false);
});

test("discord grants key on the linked discord id", () => {
	assert.ok(gateCommand("!trust", discord("111"), AUTH).allowed);
	const wrongId = gateCommand("!trust", discord("444"), AUTH);
	assert.equal(wrongId.allowed, false);
	assert.equal(wrongId.reply, "Not the owner.");
	assert.ok(gateCommand("!auth", discord("444"), AUTH).allowed);
	const stranger = gateCommand("!auth", discord("999"), AUTH);
	assert.equal(stranger.allowed, false);
	assert.equal(stranger.reply, "Not an admin.");
	// Owner with no linked Discord: nobody can grant from Discord.
	const unlinked = { ...AUTH, ownerDiscordId: null };
	assert.equal(gateCommand("!trust", discord("111"), unlinked).allowed, false);
});

test("web chat can never grant", () => {
	const refused = gateCommand("!trust", { origin: "web" }, AUTH);
	assert.equal(refused.allowed, false);
});

test("refusal lines are chat-safe ascii under 128 chars", () => {
	const cases = [
		gateCommand("!toggle", game("nobody"), AUTH),
		gateCommand("!trust", game("76500000000000004"), AUTH),
		gateCommand("!trust", game("nobody"), AUTH),
		gateCommand("!auth", game("nobody"), AUTH),
		gateCommand("!trust", discord("999"), AUTH),
		gateCommand("!auth", discord("999"), AUTH),
		gateCommand("!trust", { origin: "web" }, AUTH),
	];
	for (const { reply } of cases) {
		assert.ok(reply, "refusal should carry a line");
		assert.ok(reply.length <= 128, reply);
		assert.match(reply, /^[\x20-\x7e]+$/, reply);
	}
});

test("helpCommands filters by role and grant capability", () => {
	const all = ["!pop", "!time", "!wipe", "!help", "!toggle", "!track", "!trust", "!untrust", "!admin", "!unadmin", "!auth", "!unauth", "!bypassauth", "!unbypassauth"];
	// Guest: only the four.
	assert.deepEqual(helpCommands(all, game("nobody"), AUTH), ["!pop", "!time", "!wipe", "!help"]);
	// Member: ordinary roster, no grants.
	assert.deepEqual(
		helpCommands(all, game("76500000000000003"), AUTH),
		["!pop", "!time", "!wipe", "!help", "!toggle", "!track"],
	);
	// Officer: ordinary + auth/unauth.
	assert.deepEqual(
		helpCommands(all, game("76500000000000004"), AUTH),
		["!pop", "!time", "!wipe", "!help", "!toggle", "!track", "!auth", "!unauth"],
	);
	// Owner: everything.
	assert.deepEqual(helpCommands(all, game("76500000000000001"), AUTH), all);
	// Identity-less (legacy/web): ordinary roster only.
	assert.deepEqual(
		helpCommands(all, null, AUTH),
		["!pop", "!time", "!wipe", "!help", "!toggle", "!track"],
	);
});
