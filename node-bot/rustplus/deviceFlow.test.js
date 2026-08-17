const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");

// Exercise the wipe/destroyed/add/remove lifecycle on RustPlusBot.prototype with
// injected fakes (no socket, no backend) — the same style as trackFlow.test.js.
// Object.create skips the constructor (which would dial a real websocket).

// Shorten the entity-info timeout so "device never answers" tests don't take 8s,
// and drop the scan's batch gap so multi-batch scans don't take 2.5s a batch.
RustPlusBot.ENTITY_INFO_TIMEOUT_MS = 25;
RustPlusBot.DEVICE_SCAN_GAP_MS = 0;

const flush = () => new Promise((r) => setTimeout(r, 5));

function makeBot({
	info = { wipeTime: 100, seed: 1, mapSize: 3500 },
	wipeStored = { wipeTime: "100", seed: "1", mapSize: "3500" },
	devices = {},
	entityAnswers = {}, // id -> rustplus message ("timeout" = never answer)
	groups = {}, // deviceGroups map, mutated by the setDeviceGroups fake
	clearOk = true,
	persistOk = true,
} = {}) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.log = { info() {}, warn() {}, error() {} }; // constructor normally builds this
	bot.upkeepAlerted = new Set();
	bot.watchSeen = new Set();
	bot.wipeCheckInFlight = false;
	// Command authority (constructor state too): a wipe clears the per-wipe
	// grants and leaves nothing else here.
	bot.auth = {
		playerId: "1",
		ownerSteamId: null,
		ownerDiscordId: null,
		trustedSteamIds: new Set(),
		officerSteamIds: new Set(),
		officerDiscordIds: new Set(),
		wipeAuthSteamIds: new Set(["765X"]),
		authBypassed: true,
	};
	bot.sent = [];
	bot.sendTeamMessage = (m) => bot.sent.push(m);
	bot.rustplus = {
		websocket: {},
		isConnected: () => true,
		getInfo: (cb) => cb({ response: { info } }),
		getEntityInfo: (id, cb) => {
			const answer = entityAnswers[id];
			if (answer === "timeout") return; // never calls back -> timer fires
			cb(answer || { response: { entityInfo: { payload: { value: true } } } });
		},
		setEntityValue: (id, value, cb) => {
			bot.calls.entitySet.push([String(id), value]);
			cb({ response: {} });
		},
	};
	bot.serverInfo = { mapSize: 3500 };
	bot.feed = {
		resets: 0,
		resetForWipe() {
			this.resets++;
		},
	};
	bot.playerTracker = {
		trackedCount: 3,
		cleared: 0,
		clearAllForWipe() {
			this.cleared++;
			const n = this.trackedCount;
			this.trackedCount = 0;
			return n;
		},
	};
	bot.groupsState = groups;
	bot.calls = { removed: [], added: [], cleared: 0, wipeSet: [], entitySet: [], groupsSet: [] };
	bot.botManager = {
		getDevices: async () => devices,
		getDeviceGroups: async () => bot.groupsState,
		setDeviceGroups: async (id, next) => {
			bot.calls.groupsSet.push(next);
			bot.groupsState = next;
			return true;
		},
		getWipeState: async () => wipeStored,
		setWipeState: async (id, state) => {
			bot.calls.wipeSet.push(state);
			return persistOk;
		},
		clearDevices: async () => {
			bot.calls.cleared++;
			return clearOk;
		},
		removeDevice: async (id, deviceId) => {
			bot.calls.removed.push(deviceId);
			return true;
		},
		addDevice: async (id, name, deviceId) => {
			bot.calls.added.push([name, deviceId]);
			return true;
		},
		logChat: () => {}, // admin chat-log rows aren't under test here
	};
	return bot;
}

test("checkWipe adopts the first fingerprint silently", async () => {
	const bot = makeBot({ wipeStored: {} });
	assert.equal(await bot.checkWipe(), false);
	assert.deepEqual(bot.calls.wipeSet, [
		{ wipeTime: "100", seed: "1", mapSize: "3500" },
	]);
	assert.equal(bot.calls.cleared, 0);
	assert.deepEqual(bot.sent, []);
});

test("checkWipe: same fingerprint (plain restart) stays quiet", async () => {
	const bot = makeBot();
	assert.equal(await bot.checkWipe(), false);
	assert.equal(bot.calls.cleared, 0);
	assert.deepEqual(bot.sent, []);
});

test("checkWipe purges everything and announces on a new wipeTime", async () => {
	const bot = makeBot({
		info: { wipeTime: 200, seed: 1, mapSize: 4000 },
		devices: { 10: "tc", 11: "door" },
	});
	bot.upkeepAlerted.add("10");
	bot.lastPairedId = "11";
	assert.equal(await bot.checkWipe(), true);
	assert.equal(bot.calls.cleared, 1);
	assert.deepEqual(bot.calls.wipeSet, [
		{ wipeTime: "200", seed: "1", mapSize: "4000" },
	]);
	assert.equal(bot.upkeepAlerted.size, 0);
	assert.equal(bot.lastPairedId, null, "old-map pairing id must not survive a wipe");
	// Everything about the old map resets: the shared map feed, tracked
	// players, and the bot's own serverInfo (grid math needs the new mapSize).
	assert.equal(bot.feed.resets, 1);
	assert.equal(bot.playerTracker.cleared, 1);
	assert.equal(bot.serverInfo.mapSize, 4000);
	// Per-wipe authority dies with the map (the backend clears the doc's copy
	// inside clearDevices).
	assert.equal(bot.auth.wipeAuthSteamIds.size, 0);
	assert.equal(bot.auth.authBypassed, false);
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /Wipe detected/);
	assert.match(bot.sent[0], /2 paired devices/);
	assert.match(bot.sent[0], /3 tracked players/);
});

test("checkWipe never purges when the backend is unreachable", async () => {
	// getWipeState resolves falsy when the backend can't be reached (null here —
	// undefined would be swallowed by makeBot's destructuring default).
	const bot = makeBot({
		info: { wipeTime: 200, seed: 1, mapSize: 3500 },
		wipeStored: null,
	});
	assert.equal(await bot.checkWipe(), false);
	assert.equal(bot.calls.cleared, 0);
	assert.deepEqual(bot.sent, []);
});

test("checkWipe keeps the old baseline (and stays silent) if the purge fails", async () => {
	const bot = makeBot({
		info: { wipeTime: 200, seed: 1, mapSize: 3500 },
		devices: { 10: "tc" },
		clearOk: false,
	});
	assert.equal(await bot.checkWipe(), false);
	assert.deepEqual(bot.calls.wipeSet, []); // baseline NOT advanced -> retried next pass
	assert.deepEqual(bot.sent, []);
});

test("maintenance removes not_found devices, keeps unpowered and lagging ones", async () => {
	const bot = makeBot({
		devices: { 1: "dead", 2: "unpowered", 3: "laggy" },
		entityAnswers: {
			1: { response: { error: { error: "not_found" } } },
			2: { response: { entityInfo: { payload: {} } } }, // exists, no power/value
			3: "timeout",
		},
	});
	bot.upkeepAlerted.add("1");
	await bot.deviceMaintenance();
	assert.deepEqual(bot.calls.removed, ["1"]);
	assert.equal(bot.upkeepAlerted.has("1"), false);
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /Removed "dead" \(id 1\)/);
	assert.match(bot.sent[0], /no longer exists/);
});

test("addDevice refuses a name that's taken by another id", async () => {
	const bot = makeBot({ devices: { 100: "tc" } });
	await bot.addDevice("tc 200");
	assert.deepEqual(bot.calls.added, []);
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /already exists \(id 100\)/);
	assert.match(bot.sent[0], /!remove tc/);
});

test("addDevice refuses an id the server doesn't know", async () => {
	const bot = makeBot({
		entityAnswers: { 200: { response: { error: { error: "not_found" } } } },
	});
	await bot.addDevice("door 200");
	assert.deepEqual(bot.calls.added, []);
	assert.match(bot.sent[0], /No device with id 200/);
});

test("addDevice adds, renames, and strips copy-pasted quotes", async () => {
	const bot = makeBot({ devices: { 100: "tc" } });
	await bot.addDevice('"door" "200"');
	assert.deepEqual(bot.calls.added, [["door", "200"]]);
	assert.match(bot.sent[0], /Added "door" \(id 200\)/);

	await bot.addDevice("main-tc 100"); // same id, new name -> rename
	assert.deepEqual(bot.calls.added[1], ["main-tc", "100"]);
	assert.match(bot.sent[1], /Renamed device 100/);
});

test("!remove drops a device by name (case-insensitive)", async () => {
	const bot = makeBot({ devices: { 100: "Garage" } });
	await bot.removeDeviceByName("garage");
	assert.deepEqual(bot.calls.removed, ["100"]);
	assert.match(bot.sent[0], /Removed "Garage" \(id 100\)/);

	await bot.removeDeviceByName("nope");
	assert.match(bot.sent[1], /No device named "nope"/);
});

test("!toggle on a destroyed device removes it and says so", async () => {
	const bot = makeBot({
		devices: { 1: "pump" },
		entityAnswers: { 1: { response: { error: { error: "not_found" } } } },
	});
	bot.toggleDevice("pump");
	await flush();
	assert.deepEqual(bot.calls.removed, ["1"]);
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /"pump" no longer exists in game/);
});

test("!toggle still toggles a live device and reports the new state", async () => {
	const bot = makeBot({
		devices: { 1: "pump" },
		entityAnswers: { 1: { response: { entityInfo: { payload: { value: true } } } } },
	});
	bot.toggleDevice("pump");
	await flush();
	assert.deepEqual(bot.calls.removed, []);
	assert.deepEqual(bot.sent, ["pump is now turned off"]);
});

test("onEntityPaired: switches/monitors get the !add hint", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.onEntityPaired({ entityType: "3", entityId: "777" });
	assert.match(bot.sent[0], /Smart Switch paired \(id 111\)/);
	assert.match(bot.sent[0], /!add \[name\]/); // square, not <>: Rust eats tag-shaped hints
	assert.match(bot.sent[1], /Storage Monitor paired \(id 777\)/);
	assert.deepEqual(bot.calls.added, [], "nothing auto-saved for these types");
});

test("addDevice without an id defaults to the LAST paired device", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.onEntityPaired({ entityType: "3", entityId: "777" });
	await bot.addDevice("door");
	assert.deepEqual(bot.calls.added, [["door", "777"]]);
	assert.match(bot.sent[2], /Added "door" \(id 777\)/);
});

test("addDevice without an id and no recent pairing explains both forms", async () => {
	const bot = makeBot();
	await bot.addDevice("door");
	assert.deepEqual(bot.calls.added, []);
	assert.match(bot.sent[0], /No new pairing to add/);
	assert.match(bot.sent[0], /!add \[name\] \[id\]/);

	await bot.addDevice("");
	assert.match(bot.sent[1], /Wrong syntax/);
});

test("a successful !add consumes the pairing - the next id-less !add says so", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.addDevice("door");
	assert.deepEqual(bot.calls.added, [["door", "111"]]);
	assert.equal(bot.lastPairedId, null, "consumed by the save");

	await bot.addDevice("door2");
	assert.deepEqual(bot.calls.added.length, 1, "nothing new to add");
	assert.match(bot.sent[2], /No new pairing to add/);
});

test("an !add that saved the pending id EXPLICITLY consumes it too", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.addDevice("door 111");
	assert.equal(bot.lastPairedId, null);
});

test("an !add of a DIFFERENT explicit id leaves the pending pairing armed", async () => {
	const bot = makeBot({ devices: {} });
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.addDevice("door 222"); // older pairing message, typed id
	assert.equal(bot.lastPairedId, "111", "the fresh pairing is still nameable");
	await bot.addDevice("gate");
	assert.deepEqual(bot.calls.added, [["door", "222"], ["gate", "111"]]);
});

test("a FAILED !add does not consume the pairing", async () => {
	const bot = makeBot();
	bot.botManager.addDevice = async () => false; // backend down
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	await bot.addDevice("door");
	assert.match(bot.sent[1], /Couldn't save/);
	assert.equal(bot.lastPairedId, "111", "still there for the retry");
});

test("an id-less !add refuses a pairing older than the 10-min window", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" });
	bot.lastPairedAt = Date.now() - 11 * 60 * 1000;
	await bot.addDevice("door");
	assert.deepEqual(bot.calls.added, []);
	assert.match(bot.sent[1], /too old to trust/);
	assert.equal(bot.lastPairedId, null, "expired = gone; !add [name] [id] still works");
});

// --- stale (replayed) pairings: the FCM listener only forwards ALARM ones ---

test("a stale alarm pairing that's already saved is completely silent", async () => {
	const bot = makeBot({ devices: { 555: "alarm-555" } });
	await bot.onEntityPaired({ entityType: "2", entityId: "555" }, { stale: true });
	assert.deepEqual(bot.sent, [], "the whole point: no chat after a restart");
	assert.deepEqual(bot.calls.added, []);
	assert.ok(bot.lastPairedId == null, "a replay must not re-arm !add");
});

test("a stale alarm pairing that was never registered is the recovery: saved + announced", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "2", entityId: "555" }, { stale: true });
	assert.deepEqual(bot.calls.added, [["alarm-555", "555"]]);
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /Smart Alarm paired and saved \(id 555\)/);
	assert.ok(bot.lastPairedId == null, "still no !add re-arm");
});

test("belt and braces: a stale switch pairing reaching the bot stays silent", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "1", entityId: "111" }, { stale: true });
	assert.deepEqual(bot.sent, []);
	assert.ok(bot.lastPairedId == null);
});

test("id-less addDevice right after an alarm pairing renames the auto-saved entry", async () => {
	const bot = makeBot({ devices: { 555: "alarm-555" } });
	await bot.onEntityPaired({ entityType: "2", entityId: "555" }); // re-pair: already saved
	await bot.addDevice("raid");
	assert.deepEqual(bot.calls.added, [["raid", "555"]]);
	assert.match(bot.sent[1], /Renamed device 555/);
});

test("onEntityPaired: a Smart Alarm is saved immediately, no name needed", async () => {
	const bot = makeBot();
	await bot.onEntityPaired({ entityType: "2", entityId: "555" });
	assert.deepEqual(bot.calls.added, [["alarm-555", "555"]]);
	assert.match(bot.sent[0], /Smart Alarm paired and saved \(id 555\)/);
	assert.match(bot.sent[0], /title set in-game/);
});

test("onEntityPaired: re-pairing an already-saved alarm doesn't duplicate it", async () => {
	const bot = makeBot({ devices: { 555: "alarm-555" } });
	await bot.onEntityPaired({ entityType: "2", entityId: "555" });
	assert.deepEqual(bot.calls.added, []);
	assert.match(bot.sent[0], /re-paired \(id 555\)/);
	assert.match(bot.sent[0], /already saved as "alarm-555"/);
});

// --- !upkeep: compact overview vs per-TC detail ---

const WOOD = -151838493;
const nowSecs = () => Math.floor(Date.now() / 1000);
const tcAnswer = (secsLeft, items = []) => ({
	response: {
		entityInfo: {
			payload: {
				hasProtection: true,
				// +30s slack so the test's own runtime can't flip the minute down.
				protectionExpiry: nowSecs() + secsLeft + 30,
				items,
			},
		},
	},
});

function makeUpkeepBot() {
	const bot = makeBot({
		devices: { 1: "main", 2: "outer1", 3: "box" },
		entityAnswers: {
			1: tcAnswer(3 * 3600 + 10 * 60, [
				{ itemId: WOOD, quantity: 1000 },
				{ itemId: 200797843, quantity: 1 }, // tool -> hidden from stock
			]),
			2: tcAnswer(10 * 3600 + 5 * 60),
			// 3 keeps makeBot's default answer: a plain switch payload, not a TC
		},
	});
	bot.allItems = [{ itemId: WOOD, itemName: "Wood" }];
	bot.paymentItems = [];
	return bot;
}

test("!upkeep (no args) sends ONE compact hours-only line, no stock", async () => {
	const bot = makeUpkeepBot();
	await bot.upkeepInfo("");
	assert.deepEqual(bot.sent, ["main - 3hr10min, outer1 - 10hr05min"]);
});

test("!upkeep <name> shows the precise time and the material stock", async () => {
	const bot = makeUpkeepBot();
	await bot.upkeepInfo("main");
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /^main - Upkeep: 3h 10m left \| Wood 1000$/);
});

test("!upkeep <name> guards: unknown name, non-TC device", async () => {
	const bot = makeUpkeepBot();
	await bot.upkeepInfo("nope");
	assert.match(bot.sent[0], /No device named "nope"/);
	await bot.upkeepInfo("box");
	assert.match(bot.sent[1], /"box" is not a TC monitor/);
});

// --- presence notifications (same stub harness) ---

test("teammate join/leave goes to the bound Discord channel only", () => {
	const bot = makeBot();
	bot.discordChannel = "chan1";
	bot.discordMsgs = [];
	bot.botManager.sendMessageToBoundChannels = (ch, msg) =>
		bot.discordMsgs.push([ch, msg]);

	const prev = [
		{ steamId: "76001", name: "Nils", isOnline: false },
		{ steamId: "76002", name: "Marlo", isOnline: true },
	];
	const curr = [
		{ steamId: "76001", name: "Nils", isOnline: true },
		{ steamId: "76002", name: "Marlo", isOnline: false },
	];
	bot.notifyPresenceChanges(prev, curr);
	assert.deepEqual(bot.discordMsgs, [
		["chan1", "🟢 Nils is online"],
		["chan1", "🔴 Marlo went offline"],
	]);
	assert.deepEqual(bot.sent, [], "nothing goes to team chat");

	// Unbound bot: presence changes stay silent.
	bot.discordChannel = "";
	bot.discordMsgs = [];
	bot.notifyPresenceChanges(prev, curr);
	assert.deepEqual(bot.discordMsgs, []);
});

// --- device groups: !newgroup / !groupadd / !togglegroup ---

test("group lifecycle: create, add two switches, toggle sets BOTH to the group state", async () => {
	const bot = makeBot({ devices: { 100: "door", 200: "lights" } });

	await bot.createDeviceGroup("base");
	assert.match(bot.sent[0], /Created group "base"/);

	await bot.addDeviceToGroup("base door");
	await bot.addDeviceToGroup("base lights");
	assert.match(bot.sent[1], /Added "door" to group "base" \(1 devices\)/);
	assert.match(bot.sent[2], /Added "lights" to group "base" \(2 devices\)/);

	await bot.toggleDeviceGroup("base");
	assert.deepEqual(bot.calls.entitySet, [["100", true], ["200", true]],
		"every member SET to the group state, not flipped individually");
	assert.equal(bot.groupsState.base.on, true, "group remembers its own state");
	assert.match(bot.sent[3], /Group "base" is now ON - 2 set\./);

	bot.calls.entitySet.length = 0;
	await bot.toggleDeviceGroup("base");
	assert.deepEqual(bot.calls.entitySet, [["100", false], ["200", false]]);
	assert.equal(bot.groupsState.base.on, false);
	assert.match(bot.sent[4], /Group "base" is now OFF - 2 set\./);
});

test("group guards: duplicate name, unknown device, empty toggle", async () => {
	const bot = makeBot({
		devices: { 100: "door" },
		groups: { base: { devices: [], on: false } },
	});

	await bot.createDeviceGroup("BASE");
	assert.match(bot.sent[0], /Group "base" already exists/);

	await bot.addDeviceToGroup("base nope");
	assert.match(bot.sent[1], /No device named "nope"/);

	await bot.toggleDeviceGroup("base");
	assert.match(bot.sent[2], /has no devices yet/);
	assert.deepEqual(bot.calls.entitySet, []);

	await bot.toggleDeviceGroup("ghost");
	assert.match(bot.sent[3], /No group named "ghost"/);
});

test("!gremove takes a device out; the group keeps toggling the rest", async () => {
	const bot = makeBot({
		devices: { 100: "door", 200: "lights" },
		groups: { base: { devices: ["100", "200"], on: false } },
	});

	await bot.removeDeviceFromGroup("base lights");
	assert.match(bot.sent[0], /Removed "lights" from group "base" \(1 devices left\)/);
	assert.deepEqual(bot.groupsState.base.devices, ["100"]);

	await bot.toggleDeviceGroup("base");
	assert.deepEqual(bot.calls.entitySet, [["100", true]], "removed member untouched");
});

test("!gremove guards: unknown group, unknown device, non-member", async () => {
	const bot = makeBot({
		devices: { 100: "door", 200: "lights" },
		groups: { base: { devices: ["100"], on: false } },
	});
	await bot.removeDeviceFromGroup("ghost door");
	assert.match(bot.sent[0], /No group named "ghost"/);
	await bot.removeDeviceFromGroup("base nope");
	assert.match(bot.sent[1], /No device named "nope"/);
	await bot.removeDeviceFromGroup("base lights");
	assert.match(bot.sent[2], /"lights" is not in group "base"/);
	assert.deepEqual(bot.calls.groupsSet, [], "nothing persisted on a guard");
});

test("!gdelete drops the group but keeps its devices saved", async () => {
	const bot = makeBot({
		devices: { 100: "door", 200: "lights" },
		groups: {
			base: { devices: ["100", "200"], on: true },
			turrets: { devices: [], on: false },
		},
	});
	await bot.deleteDeviceGroup("base");
	assert.match(bot.sent[0], /Deleted group "base" - its 2 devices stay saved/);
	assert.deepEqual(Object.keys(bot.groupsState), ["turrets"]);
	assert.deepEqual(bot.calls.removed, [], "no device was unpaired");

	await bot.deleteDeviceGroup("ghost");
	assert.match(bot.sent[1], /No group named "ghost"/);
});

test("!t/!toggle resolves devices AND groups; a name collision prefers the device", async () => {
	const bot = makeBot({
		devices: { 100: "door", 200: "base" }, // "base" is BOTH a device and a group
		groups: { base: { devices: ["100"], on: false }, lights: { devices: ["100"], on: false } },
		entityAnswers: {
			100: { response: { entityInfo: { payload: { value: false } } } },
			200: { response: { entityInfo: { payload: { value: false } } } },
		},
	});

	await bot.toggleAny("door"); // plain device
	await flush();
	assert.deepEqual(bot.calls.entitySet, [["100", true]]);
	assert.match(bot.sent[0], /door is now turned on/);

	bot.calls.entitySet.length = 0;
	await bot.toggleAny("lights"); // group -> group semantics (SET members)
	assert.deepEqual(bot.calls.entitySet, [["100", true]]);
	assert.match(bot.sent[1], /Group "lights" is now ON/);

	bot.calls.entitySet.length = 0;
	await bot.toggleAny("base"); // collision -> the DEVICE toggles
	await flush();
	assert.deepEqual(bot.calls.entitySet, [["200", true]]);
	assert.match(bot.sent[2], /base is now turned on/);

	await bot.toggleAny("nope");
	assert.match(bot.sent[3], /No device or group named "nope"/);

	await bot.toggleAny("");
	assert.match(bot.sent[4], /Wrong syntax! Use !t/);
});

test("!groups lists names with state and member count", async () => {
	const bot = makeBot({
		groups: {
			base: { devices: ["1", "2"], on: true },
			turrets: { devices: ["3"], on: false },
		},
	});
	await bot.listDeviceGroups();
	assert.equal(bot.sent[0], "Groups: base [ON, 2], turrets [OFF, 1]");

	const empty = makeBot();
	await empty.listDeviceGroups();
	assert.match(empty.sent[0], /No groups yet/);
});

// The web dashboard's group toggle rode the same classifyGroupSet as chat, but
// dashboardState.js lost the import in the 2026-08 mixin split — every web
// toggle threw ReferenceError while !t worked fine. This is the test that was
// missing.
test("web group toggle persists the group state and SETs every member", async () => {
	const bot = makeBot({
		devices: { 20: "a", 21: "b" },
		groups: { base: { devices: ["20", "21"], on: false } },
	});
	assert.equal(await bot.setGroupValueFromWeb("base", true), true);
	assert.equal(bot.groupsState.base.on, true);
	assert.deepEqual(bot.calls.entitySet, [
		["20", true],
		["21", true],
	]);

	// Explicit target state, not a flip: sending the state the user SAW means a
	// crossed snapshot can't invert the click.
	assert.equal(await bot.setGroupValueFromWeb("base", true), true);
	assert.equal(bot.groupsState.base.on, true);

	assert.equal(await bot.setGroupValueFromWeb("nope", true), false);
	assert.equal(await bot.setGroupValueFromWeb("", true), false);
});

// A full-burst scan overran the game server's 25-token bucket on bases past
// ~25 devices and the tail was silently dropped — always the same highest-id
// devices, which read as a whole group "0/0" on the dashboard. The scan must
// never have more than one batch of entity reads in flight.
test("scanDevices paces entity reads in batches instead of one burst", async () => {
	const devices = {};
	for (let i = 1; i <= 12; i++) devices[String(100 + i)] = "d" + i;
	const bot = makeBot({ devices });
	let inflight = 0;
	let maxInflight = 0;
	bot.rustplus.getEntityInfo = (id, cb) => {
		inflight += 1;
		maxInflight = Math.max(maxInflight, inflight);
		setTimeout(() => {
			inflight -= 1;
			cb({ response: { entityInfo: { type: 1, payload: { value: false } } } });
		}, 2);
	};
	const rows = await bot.scanDevices();
	assert.equal(rows.length, 12, "every device still gets scanned");
	assert.ok(
		rows.every((r) => r.type === 1 && !r.notFound),
		"paced reads all land",
	);
	assert.ok(
		maxInflight <= RustPlusBot.DEVICE_SCAN_BATCH,
		`burst of ${maxInflight} exceeds the batch size`,
	);
});
