const { test } = require("node:test");
const assert = require("node:assert/strict");

// End-to-end coverage of the !tg* track-group chat commands and !online — the
// RustPlusBot.prototype wrappers running against a REAL PlayerTracker +
// GroupTracker (same Object.create-skips-the-constructor style as
// deviceFlow.test.js; only the bm-gateway client and persistence are stubbed,
// same fakes as groupFlow.test.js).

process.env.BM_GATEWAY_URL = "http://gateway.test"; // read by PlayerTracker ctor; client is stubbed

const RustPlusBot = require("../rustplus/RustPlusBot.js");
const PlayerTracker = require("./PlayerTracker.js");
const GroupTracker = require("./GroupTracker.js");
const { gridRef } = require("../rustplus/mapCoords.js");

const SERVER_IP = "1.2.3.4";
const MAP_SIZE = 4250;
const ok = (body) => ({ ok: true, status: 200, body });

// Same fake gateway as groupFlow.test.js: roster + per-id profiles, all calls
// counted, /v1/players/search deliberately absent (name adds are roster-only).
function makeFakeBm(state) {
	state.calls = { search: 0, roster: 0, profile: 0 };
	return {
		get: async (path) => {
			if (path === "/v1/servers/search") {
				state.calls.search++;
				return ok({
					data: [{ id: "S1", attributes: { ip: SERVER_IP, status: "online", name: "Test Server" } }],
				});
			}
			if (path === "/v1/servers/S1/roster") {
				state.calls.roster++;
				return ok({
					data: { id: "S1", type: "server" },
					included: Object.entries(state.roster || {}).map(([id, name]) => ({
						type: "player",
						id,
						attributes: { name },
					})),
				});
			}
			const m = path.match(/^\/v1\/players\/(\d+)$/);
			if (m) {
				state.calls.profile++;
				const p = (state.players || {})[m[1]];
				if (!p) return { ok: false, status: 404, body: { error: "notfound" } };
				return ok({ data: { id: m[1], attributes: { name: p.name } } });
			}
			throw new Error("unexpected GET " + path);
		},
		post: async () => ok({ data: [] }),
	};
}

function setup(state = { roster: {} }) {
	const captures = { game: [] };
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "bot-1";
	bot.server = SERVER_IP;
	bot.serverInfo = { name: "Test Server", mapSize: MAP_SIZE, seed: 1, wipeTime: 1 };
	bot.log = { info() {}, warn() {}, error() {} };
	bot.rustplus = { websocket: {}, isConnected: () => true };
	bot.teamInfo = null;
	// Both send surfaces land in the same capture — the tests assert on lines.
	bot.sendTeamMessage = (text) => captures.game.push(text);
	bot.replyDual = (game) => captures.game.push(game);
	bot.botManager = {
		getTrackedPlayers: async () => ({}),
		saveTrackedPlayers: () => {},
		getTrackedGroups: async () => ({}),
		saveTrackedGroups: () => {},
		logChat: () => {},
	};
	bot.playerTracker = new PlayerTracker(bot, makeFakeBm(state));
	bot.groupTracker = new GroupTracker(bot);
	bot.playerTracker.bmServerId = "S1";
	bot.playerTracker.serverResolved = true;
	bot.playerTracker.stateSeeded = true;
	return { bot, captures, state };
}

const last = (captures) => captures.game[captures.game.length - 1];

test("!tgnew <grid> places the group at the cell center (case-insensitive)", () => {
	const { bot, captures } = setup();
	bot.createTrackGroup("e25", "Nils");
	assert.ok(bot.groupTracker.groups.has("E25"), "group named after its cell");
	assert.match(last(captures), /^Track group E25 created\. Add players with !tgadd E25/);
});

test("!tgnew with a bogus grid explains itself and places nothing", () => {
	const { bot, captures } = setup();
	bot.createTrackGroup("Z99", "Nils");
	assert.equal(bot.groupTracker.groups.size, 0);
	assert.match(last(captures), /No grid cell "Z99" on this map/);
});

test("bare !tgnew uses the sender's own team position", () => {
	const { bot, captures } = setup();
	bot.teamInfo = {
		members: [
			{ name: "Nils", x: 800, y: 912, isOnline: true },
			{ name: "Marlo", x: 0, y: 0, isOnline: false },
		],
	};
	bot.createTrackGroup("", "Nils");
	const expected = gridRef(800, 912, MAP_SIZE);
	assert.ok(bot.groupTracker.groups.has(expected));
	assert.deepEqual(
		{ x: bot.groupTracker.groups.get(expected).x, y: bot.groupTracker.groups.get(expected).y },
		{ x: 800, y: 912 },
		"placed at the sender's exact position, not the cell center",
	);

	// Offline sender / unknown sender (a Discord-issued !tgnew): no position.
	bot.createTrackGroup("", "Marlo");
	assert.match(last(captures), /Can't read your position/);
	bot.createTrackGroup("", "SomeDiscordUser");
	assert.match(last(captures), /Can't read your position/);
	assert.equal(bot.groupTracker.groups.size, 1);
});

test("!tgadd resolves an online name through the roster into the group", async () => {
	const { bot, captures, state } = setup({ roster: { 42: "Peter" } });
	bot.createTrackGroup("E25", "Nils");
	await bot.addTrackGroupMember("e25 peter"); // group lookup is case-insensitive too
	assert.match(last(captures), /^Added Peter \(42\) to E25, currently online\./);
	assert.ok(bot.groupTracker.groups.get("E25").members.has("42"));
	assert.equal(state.calls.profile, 0, "online name adds never hit the profile endpoint");

	await bot.addTrackGroupMember("E25 peter");
	assert.match(last(captures), /already in E25/);
});

test("!tgadd renders the other GroupTracker statuses into chat", async () => {
	const { bot, captures } = setup({ roster: { 1: "Peter", 2: "Peter" } });
	bot.createTrackGroup("E25", "Nils");

	await bot.addTrackGroupMember("E25 peter"); // two online Peters
	assert.match(last(captures), /Multiple online players match .* !tgadd E25 \[id\]/);

	await bot.addTrackGroupMember("E25 Ghost"); // nobody online by that name
	assert.match(last(captures), /No online player matching "Ghost".*BM id/);

	await bot.addTrackGroupMember("F1 someone"); // no such group
	assert.match(last(captures), /No track group "F1"/);

	await bot.addTrackGroupMember("E25"); // missing query
	assert.match(last(captures), /Wrong syntax/);
});

test("!tgremove matches id and name, !tgdelete drops the group", async () => {
	const { bot, captures } = setup({ roster: { 42: "Peter", 43: "Bob" } });
	bot.createTrackGroup("E25", "Nils");
	await bot.addTrackGroupMember("E25 peter");
	await bot.addTrackGroupMember("E25 bob");

	bot.removeTrackGroupMember("E25 nosuch");
	assert.match(last(captures), /Nobody matching "nosuch" in E25/);

	bot.removeTrackGroupMember("E25 peter");
	assert.match(last(captures), /Removed Peter from E25/);
	assert.ok(!bot.groupTracker.groups.get("E25").members.has("42"));

	bot.removeTrackGroupMember("E25 43"); // by BM id
	assert.match(last(captures), /Removed Bob from E25/);

	bot.deleteTrackGroup("e25");
	assert.match(last(captures), /Track group E25 deleted/);
	assert.equal(bot.groupTracker.groups.size, 0);
	bot.deleteTrackGroup("E25");
	assert.match(last(captures), /No track group "E25"/);
});

test("!tgroups lists every group with its online count and names", async () => {
	const { bot, captures } = setup({ roster: { 42: "Peter" } });
	bot.listTrackGroups();
	assert.match(last(captures), /No track groups\. !tgnew/);

	bot.createTrackGroup("E25", "Nils");
	bot.createTrackGroup("A1", "Nils");
	await bot.addTrackGroupMember("E25 peter");
	bot.groupTracker.groups.get("A1").members.set("77", { name: "Ghost", online: false });
	bot.listTrackGroups();
	assert.equal(last(captures), "E25 1/1 on (Peter) | A1 0/1 on");
});

test("!online without args sums up who is on, with group annotations", async () => {
	const now = Date.now();
	const { bot, captures } = setup({ roster: { 42: "Peter" } });
	// Flat-tracked Peter (online) + group-tracked Ghost (offline, seen 2m ago).
	bot.playerTracker.tracked.set("42", { trackedName: "peter", lastName: "Peter", online: true });
	bot.createTrackGroup("E25", "Nils");
	bot.groupTracker.groups
		.get("E25")
		.members.set("77", { name: "Ghost", online: false, lastSeenAt: now - 125_000 });

	await bot.trackedOnline("");
	assert.equal(last(captures), "Online now: Peter - 1 of 2 tracked.");
});

test("!online <name> answers on/off with last-seen, across list and groups", async () => {
	const now = Date.now();
	const { bot, captures } = setup({ roster: { 42: "Peter" } });
	bot.playerTracker.tracked.set("42", { trackedName: "peter", lastName: "Peter", online: true });
	bot.createTrackGroup("E25", "Nils");
	bot.groupTracker.groups
		.get("E25")
		.members.set("77", { name: "Ghost", online: false, lastSeenAt: now - 125_000 });

	await bot.trackedOnline("Peter");
	assert.equal(last(captures), "Peter is ONLINE right now.");

	await bot.trackedOnline("ghost"); // group member, case-insensitive
	assert.equal(last(captures), "Ghost (E25) is offline - last seen 2m ago.");

	await bot.trackedOnline("nosuch");
	assert.match(last(captures), /"nosuch" isn't tracked/);
});

test("!online refreshes through the poll first — a roster change flips the answer", async () => {
	const { bot, captures, state } = setup({ roster: { 42: "Peter" } });
	// online entries always carry the stamp of the poll that saw them (bind/poll).
	bot.playerTracker.tracked.set("42", {
		trackedName: "Peter",
		lastName: "Peter",
		online: true,
		lastSeenAt: Date.now() - 120_000,
	});

	state.roster = {}; // Peter logged off since the last 2-minute poll
	await bot.trackedOnline("Peter");
	// The poll announces the leave (nothing gets swallowed), then the answer.
	assert.equal(captures.game[captures.game.length - 2], "Peter left the server.");
	assert.match(last(captures), /^Peter is offline - last seen /);
	assert.equal(state.calls.roster, 1, "one cache-first roster read per !online");
});

test("!online with nothing tracked at all says so", async () => {
	const { bot, captures } = setup();
	await bot.trackedOnline("");
	assert.match(last(captures), /Not tracking anyone/);
});
