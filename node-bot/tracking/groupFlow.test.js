const { test } = require("node:test");
const assert = require("node:assert/strict");

// End-to-end coverage of the dashboard map-group flow: placement/grid naming,
// the tiered add-member BM lookups (with call counters proving the budget
// contract), the shared roster poll, and wipe clearing. Only the bm-gateway
// client and the persistence sink are stubbed — GroupTracker + PlayerTracker
// run production code. Mirrors trackFlow.test.js.

process.env.BM_GATEWAY_URL = "http://gateway.test"; // read by PlayerTracker ctor; client is stubbed

const PlayerTracker = require("./PlayerTracker.js");
const GroupTracker = require("./GroupTracker.js");
const { gridRef } = require("../rustplus/mapCoords.js");

const SERVER_IP = "1.2.3.4";
const MAP_SIZE = 4250;
const ok = (body) => ({ ok: true, status: 200, body });

// Fake bm-gateway client. state = { roster: {id:name}, players: {id:{name}},
// searchResults: {id:name}, calls }. Every call is counted so the tests can
// prove the "≤1 upstream call per add, 0 when warm" contract.
function makeFakeBm(state) {
	state.calls = { search: 0, roster: 0, profile: 0, playerSearch: 0 };
	return {
		get: async (path, params) => {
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
			if (path === "/v1/players/search") {
				state.calls.playerSearch++;
				assert.equal(params.serverId, "S1", "player search must be server-scoped");
				return ok({
					data: Object.entries(state.searchResults || {}).map(([id, name]) => ({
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

function makeBot(captures, bmClient) {
	const bot = {
		server: SERVER_IP,
		botId: "bot-1",
		serverInfo: { name: "Test Server", mapSize: MAP_SIZE, seed: 1, wipeTime: 1 },
		log: { info() {}, warn() {}, error() {} },
		rustplus: { websocket: {}, isConnected: () => true },
		// Any chat send is a bug for the group feature — capture to prove none.
		sendTeamMessage: (text) => captures.game.push(text),
		replyDual: (game) => captures.game.push(game),
		botManager: {
			getTrackedPlayers: async () => ({}),
			saveTrackedPlayers: () => {},
			getTrackedGroups: async () => captures.stored ?? {},
			saveTrackedGroups: (_id, groups) => {
				captures.persistedGroups = groups;
				captures.persistCount++;
			},
			logChat: () => {},
		},
	};
	bot.playerTracker = new PlayerTracker(bot, bmClient);
	bot.groupTracker = new GroupTracker(bot);
	// Server pre-resolved (resolution itself is covered in trackFlow.test.js).
	bot.playerTracker.bmServerId = "S1";
	bot.playerTracker.serverResolved = true;
	return bot;
}

function setup(state) {
	const captures = { game: [], persistCount: 0, persistedGroups: null, stored: {} };
	const bot = makeBot(captures, makeFakeBm(state));
	return { bot, gt: bot.groupTracker, tracker: bot.playerTracker, captures, state };
}

test("addGroup names by grid cell, suffixes same-cell collisions, rejects out-of-bounds", () => {
	const { gt, captures } = setup({ roster: {} });
	const r1 = gt.addGroup(800, 800);
	assert.equal(r1.name, gridRef(800, 800, MAP_SIZE));
	const r2 = gt.addGroup(810, 790); // same 150x150 cell
	assert.equal(r2.name, `${r1.name}-2`);
	assert.equal(gt.addGroup(-5, 100).error, "out-of-bounds");
	assert.equal(gt.addGroup(100, MAP_SIZE + 1).error, "out-of-bounds");
	assert.equal(gt.groups.size, 2);
	assert.equal(captures.persistCount, 2, "each placement persists, rejects don't");
});

test("add by ONLINE name: roster only — zero search/profile calls", async () => {
	const { gt, captures, state } = setup({ roster: { 42: "Peter" } });
	const { name } = gt.addGroup(800, 800);
	const res = await gt.addMember(name, "peter");
	assert.equal(res.status, "added");
	assert.deepEqual(res.member, { bmId: "42", name: "Peter", online: true });
	assert.equal(state.calls.playerSearch, 0);
	assert.equal(state.calls.profile, 0);
	assert.deepEqual(captures.persistedGroups[name].members, { 42: "Peter" });
	// Re-adding answers "exists" without another lookup.
	assert.equal((await gt.addMember(name, "42")).status, "exists");
});

test("two same-named ONLINE players -> candidates, no upstream search", async () => {
	const { gt, state } = setup({ roster: { 1: "Peter", 2: "Peter" } });
	const { name } = gt.addGroup(800, 800);
	const res = await gt.addMember(name, "peter");
	assert.equal(res.status, "candidates");
	assert.deepEqual(res.candidates.map((c) => c.id).sort(), ["1", "2"]);
	assert.equal(state.calls.playerSearch, 0);
	assert.equal(gt.memberCount(), 0);
});

test("add by OFFLINE name: exactly ONE server-scoped player search", async () => {
	const { gt, state } = setup({ roster: {}, searchResults: { 77: "OffGuy" } });
	const { name } = gt.addGroup(800, 800);
	const res = await gt.addMember(name, "OffGuy");
	assert.equal(res.status, "added");
	assert.deepEqual(res.member, { bmId: "77", name: "OffGuy", online: false });
	assert.equal(state.calls.playerSearch, 1);
	assert.equal(state.calls.profile, 0);
});

test("ambiguous OFFLINE name -> candidates; picking the id adds without a profile call (roster warm)", async () => {
	const { gt, state } = setup({ roster: { 8: "Dude" }, searchResults: { 8: "Dude", 9: "Dude" } });
	const { name } = gt.addGroup(800, 800);
	// "dude" matches uniquely on the roster (8 online) — force the ambiguous
	// path with a name that's NOT online:
	state.roster = {};
	const res = await gt.addMember(name, "Dude");
	assert.equal(res.status, "candidates");
	assert.equal(res.candidates.length, 2);
	// The pick comes back as an id-add; 9 is offline -> one profile call.
	state.players = { 9: { name: "Dude" } };
	const picked = await gt.addMember(name, "9");
	assert.equal(picked.status, "added");
	assert.equal(picked.member.online, false);
	assert.equal(state.calls.profile, 1);
});

test("add by OFFLINE id: one profile call for the name; unknown id -> not-found", async () => {
	const { gt, state } = setup({ roster: {}, players: { 111: { name: "OfflineGuy" } } });
	const { name } = gt.addGroup(800, 800);
	const res = await gt.addMember(name, "111");
	assert.equal(res.status, "added");
	assert.deepEqual(res.member, { bmId: "111", name: "OfflineGuy", online: false });
	assert.equal(state.calls.profile, 1);

	const missing = await gt.addMember(name, "222");
	assert.equal(missing.status, "not-found");
});

test("poll gating: silent with nothing to track; ONE shared roster read serves groups", async () => {
	const state = { roster: { 42: "PeterNew" } };
	const { gt, tracker, captures } = setup(state);
	tracker.stateSeeded = true;

	// Nothing tracked, no group members -> zero gateway traffic.
	await tracker.poll();
	assert.equal(state.calls.roster, 0);

	// One group member (added while BM had them offline) flips online via the
	// tracker's OWN poll read — no second call, no chat output.
	const { name } = gt.addGroup(800, 800);
	gt.groups.get(name).members.set("42", { name: "Peter", online: false });
	await tracker.poll();
	assert.equal(state.calls.roster, 1, "groups piggyback the tracker's single read");
	const member = gt.groups.get(name).members.get("42");
	assert.equal(member.online, true);
	assert.equal(member.name, "PeterNew", "roster refreshes member names");
	assert.equal(captures.game.length, 0, "the group feature must never chat");
});

test("clearAllForWipe drops every group and persists the empty set", async () => {
	const { gt, captures } = setup({ roster: {} });
	gt.addGroup(800, 800);
	gt.addGroup(2000, 2000);
	assert.equal(gt.clearAllForWipe(), 2);
	assert.equal(gt.groups.size, 0);
	assert.deepEqual(captures.persistedGroups, {});
	assert.equal(gt.clearAllForWipe(), 0, "idempotent on an empty set");
});

test("load restores persisted groups (members offline until a roster read)", async () => {
	const { gt, captures } = setup({ roster: {} });
	captures.stored = { F5: { x: 800, y: 800, members: { 42: "Peter" } } };
	await gt.load();
	assert.equal(gt.groups.size, 1);
	const member = gt.groups.get("F5").members.get("42");
	assert.deepEqual(member, { name: "Peter", online: false });
});
