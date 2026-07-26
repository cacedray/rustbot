const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const FeedStateStore = require("./feedStateStore.js");

const tmpFile = () =>
	path.join(
		fs.mkdtempSync(path.join(os.tmpdir(), "feedstore-")),
		"feedState.json",
	);

test("round trip: put + flush, then a new store reads it back", () => {
	const file = tmpFile();
	const store = new FeedStateStore(file);
	store.put("1.2.3.4:28082", { lastHeli: 123, pendingLoot: [] });
	store.put("5.6.7.8:28082", { lastHeli: 456, pendingLoot: [] });
	store.flush(); // what BotManager.shutdown does

	const reopened = new FeedStateStore(file);
	assert.equal(reopened.get("1.2.3.4:28082").lastHeli, 123);
	assert.equal(reopened.get("5.6.7.8:28082").lastHeli, 456);
	assert.equal(reopened.get("nope:1"), null);
});

test("a missing file starts empty; a torn file starts empty instead of throwing", () => {
	const file = tmpFile();
	assert.equal(new FeedStateStore(file).get("k"), null);

	fs.writeFileSync(file, '{"half": {"lastHeli"');
	const store = new FeedStateStore(file);
	assert.equal(store.get("half"), null, "corrupt JSON is treated as no state");
	// And the store still works after the bad read.
	store.put("k", { lastHeli: 1 });
	store.flush();
	assert.equal(new FeedStateStore(file).get("k").lastHeli, 1);
});

test("puts debounce into one write, and flush() lands a pending write early", async () => {
	const file = tmpFile();
	const store = new FeedStateStore(file);
	store.put("a", { n: 1 });
	store.put("a", { n: 2 });
	store.put("b", { n: 3 });
	assert.equal(fs.existsSync(file), false, "nothing written synchronously");

	store.flush();
	const reopened = new FeedStateStore(file);
	assert.equal(reopened.get("a").n, 2, "last put wins");
	assert.equal(reopened.get("b").n, 3);
	assert.equal(store.writeTimer, null, "flush cancelled the pending debounce");
});
