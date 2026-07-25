const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");
const RustCommandHandler = require("./RustCommandHandler.js");
const allItems = require("../rustItems.json");
const paymentItems = require("../paymentIds.json");

// !compete from the chat dispatch down, against the REAL item + payment tables
// and the marker shape the feed actually holds — only the chat sink is a fake.
// (Object.create skips the constructor, which would dial a websocket.)

const MP5 = 1318558775; // matchItemId("mp5a4"), see rustItems.json
const SCRAP = "-932201673";
const SULFUR = "-1157596551";

function makeBot(markers) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.log = { info() {}, warn() {}, error() {} };
	bot.sent = [];
	bot.sendTeamMessage = (m) => bot.sent.push(m);
	bot.allItems = allItems;
	bot.paymentItems = paymentItems;
	bot.serverInfo = { mapSize: 4000 };
	bot.feed = { latestMarkers: markers }; // a warm feed: no getMapMarkers call
	return bot;
}

function dispatch(bot, line) {
	const handler = new RustCommandHandler(null, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	});
	handler.dispatch(line, "Nils");
}

function vendy(orders, id = 1) {
	return { id, type: 3, x: 1000, y: 2000, sellOrders: orders };
}
function order(over = {}) {
	return {
		itemId: MP5,
		quantity: 1,
		currencyId: SCRAP,
		costPerItem: 100,
		amountInStock: 2,
		...over,
	};
}

test("!compete answers under the market's item name, not the typed shorthand", () => {
	const bot = makeBot([
		vendy([order({ costPerItem: 140 })], 1),
		vendy([order({ costPerItem: 120 }), order({ currencyId: SULFUR, costPerItem: 480 })], 2),
	]);
	dispatch(bot, "!compete mp5"); // fuzzy: resolves to MP5A4
	assert.equal(bot.sent.length, 2);
	assert.match(bot.sent[0], /^MP5A4 - 2 shops selling\. Cheapest each: 120 scrap \([A-Z]+\d+\), 480 sulfur \([A-Z]+\d+\)$/);
	assert.equal(bot.sent[1], "Undercut at: 114 scrap, 456 sulfur (5% under, per item)");
});

test("!compete on an item nobody lists says the price is yours to set", () => {
	const bot = makeBot([vendy([order({ itemId: 999 })])]);
	dispatch(bot, "!compete mp5a4");
	assert.deepEqual(bot.sent, [
		"Nobody is selling MP5A4 right now - you set the price.",
	]);
});

test("!compete with no argument / an unknown item explains itself", () => {
	const bot = makeBot([]);
	dispatch(bot, "!compete");
	assert.match(bot.sent[0], /Try: !compete mp5a4/);
	dispatch(bot, "!compete zzzzzzzzzz");
	assert.match(bot.sent[1], /No item found/);
});

test("!compete reads the shared feed snapshot — no Rust+ call of its own", () => {
	// A bot whose rustplus would throw if touched: the warm feed must satisfy it.
	const bot = makeBot([vendy([order()])]);
	bot.rustplus = {
		getMapMarkers() {
			throw new Error("!compete must not spend a marker call");
		},
	};
	dispatch(bot, "!compete mp5a4");
	assert.match(bot.sent[0], /MP5A4 - 1 shop selling/);
});
