const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustCommandHandler = require("./RustCommandHandler.js");

// In-game chat is open to whoever is in the team, and the BattleMetrics
// allowance those commands spend is one global bucket shared by every bot of
// every tenant. One hostile player typing !tracki with a fresh id once a second
// could empty it for the whole platform, stalling every other bot's roster poll.

function rig() {
	const clock = { t: 0, now: () => clock.t };
	const sent = [];
	const ran = [];
	const bot = {
		sendTeamMessage: (m) => sent.push(m),
		log: { info() {}, warn() {} },
		trackPlayerById: (a) => ran.push(["tracki", a]),
		trackPlayer: (a) => ran.push(["track", a]),
		listTracked: () => ran.push(["tracklist"]),
		translateMessage: (a) => ran.push(["translate", a]),
	};
	const rustplus = { getInfo: (cb) => ran.push(["pop"]) };
	const handler = new RustCommandHandler(rustplus, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	}, clock.now);
	return { handler, clock, sent, ran };
}

test("a burst of !tracki is served, then refused", () => {
	const { handler, ran } = rig();

	for (let i = 0; i < 20; i++) handler.dispatch(`!tracki 10000${i}`, "Mallory");

	// The burst size is the budget's capacity; everything past it is dropped.
	assert.equal(ran.length, 8);
	assert.deepEqual(ran[0], ["tracki", "100000"]);
});

test("the refusal is announced once, not once per refused command", () => {
	const { handler, sent } = rig();

	for (let i = 0; i < 50; i++) handler.dispatch(`!tracki 10000${i}`, "Mallory");

	const notices = sent.filter((m) => m.startsWith("Slow down"));
	assert.equal(notices.length, 1);
	// The notice is itself a chat send, so it has to fit Rust's limits.
	assert.ok(notices[0].length <= 128);
	assert.ok(/^[\x20-\x7e]*$/.test(notices[0]), "in-game chat is ASCII only");
});

test("the budget refills, so a throttled team is not locked out", () => {
	const { handler, clock, ran } = rig();
	for (let i = 0; i < 20; i++) handler.dispatch(`!tracki 10000${i}`, "Mallory");
	assert.equal(ran.length, 8);

	clock.t += 60_000; // a minute earns 10 tokens, but the bucket holds 8
	for (let i = 0; i < 20; i++) handler.dispatch(`!tracki 20000${i}`, "Mallory");

	assert.equal(ran.length, 16);
});

test("commands that cost nobody else anything are never throttled", () => {
	const { handler, ran } = rig();
	for (let i = 0; i < 20; i++) handler.dispatch("!tracki 1", "Mallory");
	ran.length = 0;

	for (let i = 0; i < 30; i++) handler.dispatch("!tracklist", "Mallory");

	assert.equal(ran.length, 30);
});

// DeepL's free tier is a 1M-character LIFETIME cap on one key shared by every
// tenant, so there is no next month to wait for.
test("!translate is capped per minute", () => {
	const { handler, ran } = rig();

	for (let i = 0; i < 30; i++) handler.dispatch("!translate es hola", "Mallory");

	assert.equal(ran.length, 5);
});

test("a day of flooding cannot cost more than the daily allowance", () => {
	const { handler, clock, ran } = rig();

	// A full day of hammering, a minute at a time.
	for (let minute = 0; minute < 24 * 60; minute++) {
		for (let i = 0; i < 30; i++) handler.dispatch("!translate es hola", "Mallory");
		clock.t += 60_000;
	}

	// The burst bucket alone would have allowed 5 a minute, i.e. 7200. The daily
	// bucket serves its capacity plus one day of refill and no more.
	assert.ok(ran.length <= 130, `served ${ran.length}`);
	assert.ok(ran.length >= 100, `served ${ran.length}`);
});

// If the daily bucket were checked first, a flood would drain a whole day's
// allowance in seconds without a single translation being served — the griefer
// would get what they came for by being refused.
test("the daily allowance is not spent on requests the burst limit refuses", () => {
	const { handler, ran } = rig();

	for (let i = 0; i < 1000; i++) handler.dispatch("!translate es hola", "Mallory");

	assert.equal(ran.length, 5);
	assert.equal(handler.budgets.translateDaily.tokens, 15);
});

test("an unknown command spends nothing", () => {
	const { handler, ran } = rig();

	for (let i = 0; i < 50; i++) handler.dispatch("!notacommand", "Mallory");
	for (let i = 0; i < 8; i++) handler.dispatch(`!tracki 3000${i}`, "Nils");

	assert.equal(ran.length, 8);
});

// The handler is rebuilt on every reconnect because it closes over the socket.
// Budgets built inside it therefore reset on the very event the entity budget
// exists to prevent: flooding the device commands empties the game server's
// token bucket, the server drops the socket, and the rebuild handed the flood a
// fresh allowance.
test("a reconnect does not refill the budgets", () => {
	const clock = { t: 0, now: () => clock.t };
	const ran = [];
	const bot = {
		sendTeamMessage: () => {},
		log: { info() {}, warn() {} },
		upkeepInfo: () => ran.push("upkeep"),
	};
	const budgets = RustCommandHandler.newBudgets(clock.now);
	const mk = () => new RustCommandHandler(null, bot, {}, clock.now, budgets);

	let handler = mk();
	for (let i = 0; i < 40; i++) handler.dispatch("!upkeep", "Mallory");
	const afterFlood = ran.length;

	handler = mk(); // the socket dropped and came back
	for (let i = 0; i < 40; i++) handler.dispatch("!upkeep", "Mallory");

	assert.equal(ran.length, afterFlood, "the rebuild must not hand out a fresh allowance");
});

test("a fresh bot does get its own budgets", () => {
	const clock = { t: 0, now: () => clock.t };
	const a = RustCommandHandler.newBudgets(clock.now);
	const b = RustCommandHandler.newBudgets(clock.now);
	assert.notEqual(a.entity, b.entity);
});
