const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");
const RustCommandHandler = require("./RustCommandHandler.js");
const { SHELVED_NOTICE } = require("./shelvedCommands.js");
const allItems = require("../rustItems.json");
const paymentItems = require("../paymentIds.json");

// !compete against the REAL item + payment tables and the marker shape the feed
// actually holds — only the chat sink is a fake. (Object.create skips the
// constructor, which would dial a websocket.)
//
// The CHAT ROUTE to !compete is shelved: Rust+ stopped sending the vending
// markers every one of these reads (rustplus/shelvedCommands.js). The logic is
// untouched and still locked down here, driven the way the command table drives
// it; the last test covers the shelf itself.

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

function handlerFor(bot) {
	return new RustCommandHandler(null, bot, {
		logChat() {},
		sendMessageToBoundChannels() {},
	});
}

// Split and rejoin exactly as RustCommandHandler.dispatch does before it calls
// competePrices, so the argument these see is the argument chat would produce.
function dispatch(bot, line) {
	const [, ...rest] = line.split(/\s+/);
	bot.competePrices(rest.join(" "));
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
	assert.equal(bot.sent.length, 1);
	assert.match(
		bot.sent[0],
		/^MP5A4 - 2 shops selling\. Cheapest each: 120 scrap \([A-Z]+\d+\), 480 sulfur \([A-Z]+\d+\)$/,
	);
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

test("!compete is shelved from chat, and says why once", () => {
	const bot = makeBot([vendy([order()])]);
	bot.log.info = () => {};
	const handler = handlerFor(bot);
	handler.dispatch("!compete mp5a4", "Nils");
	// The shop answer would have been the FIRST line; it is not sent at all.
	assert.deepEqual(bot.sent, [SHELVED_NOTICE]);
});
