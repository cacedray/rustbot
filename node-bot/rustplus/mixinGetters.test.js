const test = require("node:test");
const assert = require("node:assert");
const RustPlusBot = require("./RustPlusBot.js");

// Object.assign EVALUATES getters at assign time and copies the resulting
// value. When the mixin split moved `get pairingBroken()` into pairingProbe.js
// and applied it with Object.assign, the prototype got the constant `false` -
// which silently disabled the entire pairing latch (stats read
// pairingRejected:false on genuinely rejected bots, quiet mode never engaged,
// and the reject retry looped getInfo every 3s forever). The mixins are now
// applied by property descriptor; this test keeps them that way.
test("mixin getters land on the prototype as getters, not frozen values", () => {
	const d = Object.getOwnPropertyDescriptor(
		RustPlusBot.prototype,
		"pairingBroken",
	);
	assert.ok(d, "pairingBroken missing from the prototype entirely");
	assert.strictEqual(
		typeof d.get,
		"function",
		"pairingBroken is a plain value - the mixins were applied with " +
			"Object.assign again, which flattens getters to their load-time value",
	);
});

test("pairingBroken computes from the instance's pairing state", () => {
	const probe = Object.create(RustPlusBot.prototype);
	probe.pairing = { broken: true };
	assert.strictEqual(probe.pairingBroken, true);
	probe.pairing = { broken: false };
	assert.strictEqual(probe.pairingBroken, false);
	probe.pairing = null;
	assert.strictEqual(probe.pairingBroken, false);
});
