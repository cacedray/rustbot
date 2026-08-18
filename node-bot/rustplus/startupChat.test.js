const { test } = require("node:test");
const assert = require("node:assert/strict");
const { startupChatLines, STARTED } = require("./startupChat.js");

test("cold-start chat is ascii and under rust's 128-char cap", () => {
	const lines = startupChatLines();
	assert.equal(lines[0], STARTED);
	assert.ok(lines.length >= 2, "auth note rides the started greeting");
	for (const line of lines) {
		assert.ok(line.length <= 128, `${line.length}: ${line}`);
		assert.match(line, /^[\x20-\x7e]+$/, line);
	}
});
