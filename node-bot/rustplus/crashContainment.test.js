const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");

// One Node process hosts every tenant's bot, and index.js treats an
// uncaughtException as fatal (process.exit(1)) — correctly, but it means any
// throw that reaches the event loop drops EVERY user's bot, not just the one
// that misbehaved. These cover the containment that keeps that from happening.
// (Object.create skips the constructor, which would dial a websocket.)

function makeBot(over = {}) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.logged = [];
	bot.log = {
		info() {},
		warn() {},
		error: (...args) => bot.logged.push(args.join(" ")),
	};
	bot.sent = [];
	bot.sendTeamMessage = (m) => bot.sent.push(m);
	return Object.assign(bot, over);
}

test("!heli on a bot with no serverInfo answers instead of killing the process", () => {
	// The audit's exact path: a rate-limited getInfo at connect leaves serverInfo
	// undefined, then mapCoords read .mapSize off it and threw from inside a
	// websocket callback — taking the whole fleet down with it.
	const bot = makeBot({
		serverInfo: undefined,
		feed: { lastHeli: Date.now(), heliMarker: { x: 1000, y: 2000 } },
	});

	// Chat can no longer reach !heli (rustplus/shelvedCommands.js — Rust+ stopped
	// sending event markers), so this drives the method the command table points
	// at. The crash it guards against is in heliInfo, not in the dispatch.
	assert.doesNotThrow(() => bot.heliInfo(""));
	assert.equal(bot.sent.length, 1);
	assert.match(bot.sent[0], /Patrol helicopter is currently in unknown/);
});

test("mapCoords still renders a real grid ref once serverInfo arrives", () => {
	// col floor(1000/150)=6 -> "G"; grds floor(4000/150)=26, row floor(2000/150)=13
	// -> 26-1-13 = 12. Grid numbers count down from the top of the map.
	const bot = makeBot({ serverInfo: { mapSize: 4000 } });
	assert.equal(bot.mapCoords({ x: 1000, y: 2000 }), "G12");
});

test("guard contains a throwing callback and logs it", () => {
	const bot = makeBot();

	assert.doesNotThrow(() =>
		bot.guard("team message handler", () => {
			throw new Error("boom");
		}),
	);
	assert.equal(bot.logged.length, 1);
	assert.match(bot.logged[0], /team message handler threw/);
	assert.match(bot.logged[0], /boom/);
});

test("guard returns the callback's value when nothing throws", () => {
	const bot = makeBot();
	assert.equal(
		bot.guard("whatever", () => 42),
		42,
	);
	assert.equal(bot.logged.length, 0);
});

test("guardResponse swallows a throw and reports the message as handled", () => {
	// rustplus.js only frees the seq->callback entry after the callback returns,
	// so a throw used to leak that entry as well as killing the process.
	const bot = makeBot();
	const wrapped = bot.guardResponse(() => {
		throw new TypeError("cannot read properties of undefined");
	}, "getInfo");

	let result;
	assert.doesNotThrow(() => {
		result = wrapped({ response: {} });
	});
	assert.equal(result, true);
	assert.match(bot.logged[0], /rust\+ getInfo response handler threw/);
});

test("guardResponse reports EVERY response as handled, so nothing is decoded twice", () => {
	// rustplus.js reads a falsy return as "not handled" and then decodes the whole
	// payload a second time to re-emit it as a 'message' event. No callback in the
	// repo returned true, so every response was decoded twice — the 1.5s marker
	// poll being the hottest. The wrapper answers for all of them.
	const bot = makeBot();

	assert.equal(bot.guardResponse(() => undefined, "getTeamInfo")({}), true);
	assert.equal(bot.guardResponse(() => false, "getMapMarkers")({}), true);
	assert.equal(bot.guardResponse(() => true, "getInfo")({}), true);
	assert.equal(bot.logged.length, 0, "healthy callbacks must not log");
});

test("guardResponse still runs the callback with the message", () => {
	// The return value is fixed now, so the thing worth asserting is that the real
	// handler still receives the payload.
	const bot = makeBot();
	const seen = [];
	const payload = { response: { info: { mapSize: 4000 } } };

	bot.guardResponse((msg) => seen.push(msg), "getInfo")(payload);

	assert.deepEqual(seen, [payload]);
});

test("guardedInterval contains a throwing body", (t, done) => {
	const bot = makeBot();
	const handle = bot.guardedInterval(
		"team poll",
		() => {
			throw new Error("poll blew up");
		},
		1,
	);

	setTimeout(() => {
		clearInterval(handle);
		assert.ok(bot.logged.length > 0, "the throw should have been logged");
		assert.match(bot.logged[0], /team poll threw/);
		done();
	}, 20);
});
