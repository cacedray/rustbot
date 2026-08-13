const { test } = require("node:test");
const assert = require("node:assert/strict");
const { rollupServers } = require("./serverRollup.js");

const bot = (server, serverName, extra = {}) => ({
	server,
	serverName,
	wsConnected: true,
	rustplus: null,
	...extra,
});

test("a later bot's name fills a row the first bot left unnamed", () => {
	const rows = rollupServers(
		[bot("1.2.3.4:28082", null), bot("1.2.3.4:28082", "Rustafied EU Long")],
		5,
	);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].serverName, "Rustafied EU Long");
});

test("a server where no bot has a name yet reports null, never a placeholder", () => {
	const rows = rollupServers([bot("1.2.3.4:28082", null)], 5);
	assert.equal(rows[0].serverName, null);
});

test("the first learned name wins; a nameless straggler does not clear it", () => {
	const rows = rollupServers(
		[bot("1.2.3.4:28082", "Rusticated"), bot("1.2.3.4:28082", null)],
		5,
	);
	assert.equal(rows[0].serverName, "Rusticated");
});

test("connections, connected and token sums aggregate per server key", () => {
	const rows = rollupServers(
		[
			bot("1.2.3.4:28082", "A", {
				rustplus: { lastMinTokens: 10, lastMinCalls: 4 },
			}),
			bot("1.2.3.4:28082", "A", {
				wsConnected: false,
				rustplus: { lastMinTokens: 5, lastMinCalls: 2 },
			}),
			bot("9.9.9.9:28082", "B"),
		],
		5,
	);
	const a = rows.find((r) => r.serverKey === "1.2.3.4:28082");
	assert.equal(a.connections, 2);
	assert.equal(a.connected, 1);
	assert.equal(a.tokensPerMin, 15);
	assert.equal(a.callsPerMin, 6);
	assert.equal(a.atCeiling, false);
	assert.equal(rows.find((r) => r.serverKey === "9.9.9.9:28082").connections, 1);
});

test("atCeiling flips exactly at the per-IP connection ceiling", () => {
	const five = Array.from({ length: 5 }, () => bot("1.2.3.4:28082", "A"));
	assert.equal(rollupServers(five, 5)[0].atCeiling, true);
	assert.equal(rollupServers(five.slice(0, 4), 5)[0].atCeiling, false);
});
