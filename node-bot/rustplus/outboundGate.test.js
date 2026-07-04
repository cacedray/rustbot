const { test } = require("node:test");
const assert = require("node:assert/strict");
const { shouldSend } = require("./outboundGate.js");

const WINDOW = 5000;

test("first send of a line goes out", () => {
	const sent = new Map();
	assert.equal(shouldSend(sent, "hello", 1000, WINDOW), true);
});

test("identical line inside the window is suppressed", () => {
	const sent = new Map();
	shouldSend(sent, "DMZ left the server.", 1000, WINDOW);
	assert.equal(shouldSend(sent, "DMZ left the server.", 1000 + 4999, WINDOW), false);
});

test("identical line after the window goes out again", () => {
	const sent = new Map();
	shouldSend(sent, "DMZ left the server.", 1000, WINDOW);
	assert.equal(shouldSend(sent, "DMZ left the server.", 1000 + 5000, WINDOW), true);
});

test("different lines are independent", () => {
	const sent = new Map();
	shouldSend(sent, "DMZ left the server.", 1000, WINDOW);
	assert.equal(shouldSend(sent, "DMZ joined the server.", 1001, WINDOW), true);
});

test("a suppressed attempt does not extend the window", () => {
	const sent = new Map();
	shouldSend(sent, "x", 1000, WINDOW);
	shouldSend(sent, "x", 3000, WINDOW); // suppressed — must not re-arm to 3000
	assert.equal(shouldSend(sent, "x", 6001, WINDOW), true);
});

test("map stays bounded (expired entries pruned once large)", () => {
	const sent = new Map();
	for (let i = 0; i < 250; i++) shouldSend(sent, `line ${i}`, 1000 + i, WINDOW);
	// All of these are long expired by now; a new send triggers the prune.
	shouldSend(sent, "trigger", 1000000, WINDOW);
	assert.ok(sent.size <= 201, `size ${sent.size} should have been pruned`);
});
