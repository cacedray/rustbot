const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustCommandHandler = require("./RustCommandHandler.js");
const authCommands = require("./authCommands.js");

// The role gate at the dispatch level, plus the grant commands end-to-end
// against a stubbed bot: who may run what, that grants mutate the right list,
// and that every reply stays inside Rust's chat constraints.

const OWNER = "76500000000000001"; // the paired account
const OFFICER = "76500000000000004";
const TRUSTED = "76500000000000003";
const STRANGER = "76500000000000099";

function rig() {
	const clock = { t: 0, now: () => clock.t };
	const sent = [];
	const ran = [];
	const standing = [];
	const wipeAuthSaves = [];
	const bypassSaves = [];
	const bot = {
		botId: "b1",
		playerId: OWNER,
		sendTeamMessage: (m) => sent.push(m),
		log: { info() {}, warn() {} },
		toggleAny: (a) => ran.push(["toggle", a]),
		wipeInfo: () => ran.push(["wipe"]),
		auth: {
			playerId: OWNER,
			ownerSteamId: null,
			ownerDiscordId: "111",
			trustedSteamIds: new Set([TRUSTED]),
			officerSteamIds: new Set([OFFICER]),
			officerDiscordIds: new Set(["444"]),
			wipeAuthSteamIds: new Set(),
			authBypassed: false,
		},
		teamInfo: {
			members: [
				{ steamId: OWNER, name: "Nils", isOnline: true },
				{ steamId: OFFICER, name: "Olga", isOnline: true },
				{ steamId: TRUSTED, name: "Timo", isOnline: true },
				{ steamId: STRANGER, name: "Rando", isOnline: true },
				{ steamId: "765000000000000AA", name: "Randolf", isOnline: true },
			],
		},
		botManager: {
			pushStandingChange: (botId, op, steamId) => standing.push([op, steamId]),
			saveWipeAuth: (botId, ids) => wipeAuthSaves.push(ids),
			saveAuthBypassed: (botId, on) => bypassSaves.push(on),
		},
	};
	// The grant commands are RustPlusBot mixin methods; bind them onto the stub.
	for (const [name, fn] of Object.entries(authCommands)) bot[name] = fn.bind(bot);
	const rustplus = { getInfo: (cb) => ran.push(["pop"]) };
	const handler = new RustCommandHandler(rustplus, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	}, clock.now);
	return { handler, bot, clock, sent, ran, standing, wipeAuthSaves, bypassSaves };
}

const game = (steamId) => ({ origin: "game", steamId });
const discord = (discordId) => ({ origin: "discord", discordId });

test("guest: !pop runs, !toggle is refused with one throttled line", () => {
	const { handler, sent, ran, clock } = rig();
	handler.dispatch("!pop", "Rando", game(STRANGER));
	assert.deepEqual(ran, [["pop"]]);
	for (let i = 0; i < 5; i++) handler.dispatch("!toggle door", "Rando", game(STRANGER));
	assert.equal(ran.length, 1, "no toggle ran");
	assert.deepEqual(sent, ["That command needs trust. Ask the owner or an admin."]);
	// After the notice window the line may be said again.
	clock.t += 30_000;
	handler.dispatch("!toggle door", "Rando", game(STRANGER));
	assert.equal(sent.length, 2);
});

test("member (trusted or wipe-authed) and officer run ordinary commands", () => {
	const { handler, bot, ran } = rig();
	handler.dispatch("!toggle door", "Timo", game(TRUSTED));
	handler.dispatch("!toggle door2", "Olga", game(OFFICER));
	bot.auth.wipeAuthSteamIds.add(STRANGER);
	handler.dispatch("!toggle door3", "Rando", game(STRANGER));
	assert.equal(ran.length, 3);
});

test("identity-less dispatch (legacy callers) stays ungated", () => {
	const { handler, ran } = rig();
	handler.dispatch("!toggle door", "someDiscordUser");
	assert.deepEqual(ran, [["toggle", "door"]]);
});

test("guest !help lists exactly the guest commands", () => {
	const { handler, sent } = rig();
	handler.dispatch("!help", "Rando", game(STRANGER));
	const all = sent.join(" ");
	for (const cmd of ["!pop", "!time", "!wipe", "!help"]) assert.ok(all.includes(cmd), cmd);
	for (const cmd of ["!toggle", "!track", "!trust", "!auth"]) {
		assert.ok(!new RegExp(`${cmd}\\b`).test(all), `guest help leaked ${cmd}`);
	}
});

test("owner !help lists the grant commands, member help does not", () => {
	const { handler, sent } = rig();
	handler.dispatch("!help", "Nils", game(OWNER));
	const ownerHelp = sent.join(" ");
	for (const cmd of ["!trust", "!admin", "!auth", "!bypassauth"]) {
		assert.ok(ownerHelp.includes(cmd), `owner help misses ${cmd}`);
	}
	assert.ok(!/!officer\b/.test(ownerHelp), "owner help still advertises the !officer alias");
	sent.length = 0;
	handler.dispatch("!help", "Timo", game(TRUSTED));
	const memberHelp = sent.join(" ");
	assert.ok(memberHelp.includes("!toggle"));
	assert.ok(!/!trust\b/.test(memberHelp));
	assert.ok(!/!auth\b/.test(memberHelp));
});

test("!trust adds a teammate to the standing list and persists the delta", () => {
	const { handler, bot, sent, standing } = rig();
	handler.dispatch("!trust Rando", "Nils", game(OWNER));
	assert.ok(bot.auth.trustedSteamIds.has(STRANGER));
	assert.deepEqual(standing, [["trust", STRANGER]]);
	assert.match(sent.at(-1), /^Trusted Rando\./);
});

test("!trust from an officer is refused with the !auth redirect", () => {
	const { handler, bot, sent } = rig();
	handler.dispatch("!trust Rando", "Olga", game(OFFICER));
	assert.ok(!bot.auth.trustedSteamIds.has(STRANGER));
	assert.deepEqual(sent, ["Only the owner can trust. Use !auth for this wipe."]);
});

test("!trust with an ambiguous or missing name refuses", () => {
	const { handler, bot, sent, standing } = rig();
	handler.dispatch("!trust Rand", "Nils", game(OWNER)); // Rando + Randolf
	assert.match(sent.at(-1), /More than one teammate matches/);
	handler.dispatch("!trust Nobody", "Nils", game(OWNER));
	assert.match(sent.at(-1), /is not in the team/);
	assert.equal(standing.length, 0);
	assert.ok(!bot.auth.trustedSteamIds.has(STRANGER));
});

test("!admin implies trusted; !unadmin leaves trusted; !untrust clears both", () => {
	const { handler, bot, standing } = rig();
	handler.dispatch("!admin Rando", "Nils", game(OWNER));
	assert.ok(bot.auth.officerSteamIds.has(STRANGER));
	assert.ok(bot.auth.trustedSteamIds.has(STRANGER));
	handler.dispatch("!unadmin Rando", "Nils", game(OWNER));
	assert.ok(!bot.auth.officerSteamIds.has(STRANGER));
	assert.ok(bot.auth.trustedSteamIds.has(STRANGER));
	handler.dispatch("!untrust Rando", "Nils", game(OWNER));
	assert.ok(!bot.auth.trustedSteamIds.has(STRANGER));
	assert.deepEqual(standing.map(([op]) => op), ["officer", "unofficer", "untrust"]);
	// !untrust also drops a bare officer flag.
	handler.dispatch("!untrust Olga", "Nils", game(OWNER));
	assert.ok(!bot.auth.officerSteamIds.has(OFFICER));
});

test("!officer still dispatches as a hidden alias of !admin", () => {
	const { handler, bot, sent } = rig();
	handler.dispatch("!officer Rando", "Nils", game(OWNER));
	assert.ok(bot.auth.officerSteamIds.has(STRANGER));
	assert.match(sent.at(-1), /is now an admin/);
	handler.dispatch("!unofficer Rando", "Nils", game(OWNER));
	assert.ok(!bot.auth.officerSteamIds.has(STRANGER));
	assert.match(sent.at(-1), /no longer an admin/);
});

test("officer can !auth; the grant lands in wipeAuth and persists the full set", () => {
	const { handler, bot, sent, wipeAuthSaves } = rig();
	handler.dispatch("!auth Rando", "Olga", game(OFFICER));
	assert.ok(bot.auth.wipeAuthSteamIds.has(STRANGER));
	assert.deepEqual(wipeAuthSaves, [[STRANGER]]);
	assert.match(sent.at(-1), /until wipe/);
	handler.dispatch("!unauth Rando", "Olga", game(OFFICER));
	assert.ok(!bot.auth.wipeAuthSteamIds.has(STRANGER));
	assert.deepEqual(wipeAuthSaves.at(-1), []);
});

test("member cannot !auth", () => {
	const { handler, bot, sent } = rig();
	handler.dispatch("!auth Rando", "Timo", game(TRUSTED));
	assert.ok(!bot.auth.wipeAuthSteamIds.has(STRANGER));
	assert.match(sent.at(-1), /owner or an admin/);
});

test("!bypassauth opens the gate for strangers until !unbypassauth", () => {
	const { handler, bot, ran, bypassSaves } = rig();
	handler.dispatch("!bypassauth", "Nils", game(OWNER));
	assert.equal(bot.auth.authBypassed, true);
	assert.deepEqual(bypassSaves, [true]);
	handler.dispatch("!toggle door", "Rando", game(STRANGER));
	assert.equal(ran.length, 1, "stranger toggles while bypassed");
	// Grants stay gated while bypassed.
	handler.dispatch("!trust Rando", "Rando", game(STRANGER));
	assert.ok(!bot.auth.trustedSteamIds.has(STRANGER));
	handler.dispatch("!unbypassauth", "Nils", game(OWNER));
	assert.equal(bot.auth.authBypassed, false);
});

test("discord: ordinary commands ungated, grants keyed on the linked id", () => {
	const { handler, bot, ran, sent } = rig();
	handler.dispatch("!toggle door", "randomDiscordUser", discord("999"));
	assert.equal(ran.length, 1);
	// The owner's linked id may trust; a stranger's id may not.
	handler.dispatch("!trust Rando", "nils_dc", discord("111"));
	assert.ok(bot.auth.trustedSteamIds.has(STRANGER));
	handler.dispatch("!untrust Rando", "impostor", discord("999"));
	assert.ok(bot.auth.trustedSteamIds.has(STRANGER));
	assert.equal(sent.at(-1), "Not the owner.");
	// An officer's linked id may wipe-auth.
	handler.dispatch("!auth Randolf", "olga_dc", discord("444"));
	assert.ok(bot.auth.wipeAuthSteamIds.has("765000000000000AA"));
});

test("web chat cannot grant", () => {
	const { handler, bot, sent } = rig();
	handler.dispatch("!trust Rando", "webuser", { origin: "web" });
	assert.ok(!bot.auth.trustedSteamIds.has(STRANGER));
	assert.match(sent.at(-1), /team chat or Discord/);
});

test("wipe-authing an already-trusted teammate is redirected", () => {
	const { handler, sent, wipeAuthSaves } = rig();
	handler.dispatch("!auth Timo", "Nils", game(OWNER));
	assert.equal(wipeAuthSaves.length, 0);
	assert.match(sent.at(-1), /already trusted/);
});

test("grant replies are ascii and under rust's 128-char cap", () => {
	const { handler, sent } = rig();
	handler.dispatch("!trust Rando", "Nils", game(OWNER));
	handler.dispatch("!admin Rando", "Nils", game(OWNER));
	handler.dispatch("!auth Randolf", "Nils", game(OWNER));
	handler.dispatch("!bypassauth", "Nils", game(OWNER));
	handler.dispatch("!unbypassauth", "Nils", game(OWNER));
	handler.dispatch("!untrust Rando", "Nils", game(OWNER));
	for (const line of sent) {
		assert.ok(line.length <= 128, line);
		assert.match(line, /^[\x20-\x7e]+$/, line);
	}
});
