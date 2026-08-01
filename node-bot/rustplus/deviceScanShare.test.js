const { test } = require("node:test");
const assert = require("node:assert/strict");
const RustPlusBot = require("./RustPlusBot.js");

// scanDevices() is one getEntityInfo per paired device, fired concurrently,
// against a bucket the GAME SERVER enforces by disconnecting (25 tokens, 3/s).
// The dashboard path was guarded by an in-flight flag and a 60s floor; !upkeep
// went straight through, so five chat lines on a ten-device base was 50 requests
// in five seconds and the bot got thrown off the server.
//
// Object.create skips the constructor, which would dial a real websocket.

function makeBot({ scanDelayMs = 0, scanResult = [{ id: "1", payload: {} }] } = {}) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.log = { info() {}, warn() {}, error() {} };
	bot.deviceStates = null;
	bot.deviceStatesFetchedAt = 0;
	bot.deviceScanInflight = false;
	bot.deviceScanPromise = null;
	bot.scans = 0;
	bot.scanDevices = async () => {
		bot.scans += 1;
		if (scanDelayMs) await new Promise((r) => setTimeout(r, scanDelayMs));
		return scanResult;
	};
	return bot;
}

test("a fresh scan is reused instead of re-read", async () => {
	const bot = makeBot();

	await bot.sharedDeviceScan();
	await bot.sharedDeviceScan();
	await bot.sharedDeviceScan();

	assert.equal(bot.scans, 1);
});

test("callers arriving mid-scan await the same scan", async () => {
	const bot = makeBot({ scanDelayMs: 20 });

	const results = await Promise.all([
		bot.sharedDeviceScan(),
		bot.sharedDeviceScan(),
		bot.sharedDeviceScan(),
		bot.sharedDeviceScan(),
		bot.sharedDeviceScan(),
	]);

	assert.equal(bot.scans, 1);
	for (const r of results) assert.deepEqual(r, [{ id: "1", payload: {} }]);
});

test("a stale result is re-read", async () => {
	const bot = makeBot();
	await bot.sharedDeviceScan();

	await bot.sharedDeviceScan(60_000, Date.now() + 60_001);

	assert.equal(bot.scans, 2);
});

test("noteDevicesChanged forces the next read to rescan", async () => {
	const bot = makeBot();
	await bot.sharedDeviceScan();
	assert.equal(bot.scans, 1);

	bot.noteDevicesChanged();
	await bot.sharedDeviceScan();

	assert.equal(bot.scans, 2);
});

test("a failing scan is not retried on every chat line", async () => {
	const bot = makeBot();
	bot.scanDevices = async () => {
		bot.scans += 1;
		throw new Error("backend down");
	};

	assert.equal(await bot.sharedDeviceScan(), null);
	assert.equal(await bot.sharedDeviceScan(), null);

	// The failure stamps the clock, so the second call is inside the window and
	// returns the (absent) cache rather than dialling again.
	assert.equal(bot.scans, 1);
});

test("the in-flight flag is released even when the scan throws", async () => {
	const bot = makeBot();
	bot.scanDevices = async () => {
		bot.scans += 1;
		throw new Error("backend down");
	};

	await bot.sharedDeviceScan();

	assert.equal(bot.deviceScanInflight, false);
	assert.equal(bot.deviceScanPromise, null);
});

test("!upkeep on a ten-device base costs one scan, not five", async () => {
	const bot = makeBot({
		scanDelayMs: 5,
		scanResult: Array.from({ length: 10 }, (_, i) => ({ id: String(i), payload: {} })),
	});

	await Promise.all([
		bot.collectToolCupboards(),
		bot.collectToolCupboards(),
		bot.collectToolCupboards(),
		bot.collectToolCupboards(),
		bot.collectToolCupboards(),
	]);

	assert.equal(bot.scans, 1);
});
