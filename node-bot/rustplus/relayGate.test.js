const test = require("node:test");
const assert = require("node:assert/strict");
const {
	RelayGate,
	evaluateTrip,
	gateSettingsFromEnv,
	DEFAULT_WINDOW_MS,
} = require("./relayGate.js");

// A gate with a hand-cranked clock, already loaded open (the boot read done).
function openGate(opts = {}) {
	let t = 1_789_000_000_000;
	const clock = {
		now: () => t,
		advance: (ms) => {
			t += ms;
		},
	};
	const gate = new RelayGate({ now: clock.now, ...opts });
	gate.load({ tripped: false });
	return { gate, clock };
}

const refusal = (botId, steamId, status = 403) => ({ botId, steamId, kind: "refusal", status });
const r429 = (botId, steamId = "s1") => ({ botId, steamId, kind: "429", status: 429 });

test("the gate starts CLOSED until the persisted state has been read", () => {
	const gate = new RelayGate();
	assert.equal(gate.isOpen(), false);
	assert.match(gate.closedDetail(), /not read from the backend/);
	gate.load({ tripped: false });
	assert.equal(gate.isOpen(), true);
	assert.equal(gate.closedDetail(), null);
});

test("defaults: 15 min window, 12 dials/min, 2 sockets per account; env overrides", () => {
	assert.deepEqual(gateSettingsFromEnv({}), {
		windowMs: 15 * 60 * 1000,
		maxDialsPerMin: 12,
		maxSocketsPerAccount: 2,
		maxPushRegisterPerHour: 20, // per pool (link, refresh)
		maxCameraSocketsPerAccount: 1, // beside the bots' cap (docs/camera.md 4.3)
	});
	assert.deepEqual(
		gateSettingsFromEnv({
			RELAY_GATE_WINDOW_MS: "60000",
			RELAY_MAX_DIALS_PER_MIN: "3",
			RELAY_MAX_SOCKETS_PER_ACCOUNT: "1",
			RELAY_MAX_PUSH_REGISTER_PER_HOUR: "5",
		}),
		{
			windowMs: 60000,
			maxDialsPerMin: 3,
			maxSocketsPerAccount: 1,
			maxPushRegisterPerHour: 5,
			maxCameraSocketsPerAccount: 1,
		},
	);
	// Junk falls back to the default rather than to 0 (which would mean "no traffic ever").
	assert.equal(gateSettingsFromEnv({ RELAY_MAX_DIALS_PER_MIN: "abc" }).maxDialsPerMin, 12);
});

// --- 429 rule ---

test("429 from 2 distinct bots trips the gate (any accounts)", () => {
	const { gate } = openGate();
	assert.equal(gate.record(r429("b1", "s1")).justTripped, false);
	const r = gate.record(r429("b2", "s1"));
	assert.equal(r.justTripped, true);
	assert.equal(gate.isOpen(), false);
	assert.match(gate.reason, /rate limited 2 distinct bots/);
});

test("429 from the SAME bot twice does not trip it", () => {
	const { gate } = openGate();
	gate.record(r429("b1"));
	gate.record(r429("b1"));
	assert.equal(gate.isOpen(), true);
});

test("a refresh 429 counts as pseudo-bot refresh:<steamId>", () => {
	const { gate } = openGate();
	gate.record(r429("b1", "s1"));
	const r = gate.record({ botId: "refresh:s2", steamId: "s2", kind: "429", status: 429 });
	assert.equal(r.justTripped, true);
});

// --- refusal rule ---

test("refusals from 3 bots across 2 accounts trip the gate", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	const r = gate.record(refusal("b3", "s2", 401));
	assert.equal(r.justTripped, true);
	assert.match(gate.reason, /refused 3 distinct bots across 2 Steam accounts/);
});

test("NON-trip: one account's two bots both 403ing (an expired/revoked token)", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	assert.equal(gate.isOpen(), true);
});

test("NON-trip: three bots on ONE account (needs 2 accounts)", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	gate.record(refusal("b3", "s1"));
	assert.equal(gate.isOpen(), true);
});

test("NON-trip: two bots on two accounts (needs 3 bots)", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s2"));
	gate.record(refusal("b2", "s2")); // same bot again
	assert.equal(gate.isOpen(), true);
});

test("NON-trip: a single 429 plus refusals keeps the rules separate", () => {
	const { gate } = openGate();
	gate.record(r429("b1", "s1"));
	gate.record(refusal("b2", "s2"));
	assert.equal(gate.isOpen(), true);
});

test("a refresh refusal counts toward the refusal rule as its own pseudo-bot", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	const r = gate.record(refusal("refresh:s2", "s2"));
	assert.equal(r.justTripped, true);
});

test("the window slides: old events stop counting", () => {
	const { gate, clock } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	clock.advance(DEFAULT_WINDOW_MS + 1);
	gate.record(refusal("b3", "s2"));
	assert.equal(gate.isOpen(), true, "b1/b2 aged out");
	gate.record(r429("b4"));
	clock.advance(DEFAULT_WINDOW_MS + 1);
	gate.record(r429("b5"));
	assert.equal(gate.isOpen(), true, "the first 429 aged out");
});

test("evaluateTrip is pure and honours the window", () => {
	const now = 1000000;
	assert.equal(evaluateTrip([], 1000, now), null);
	const events = [
		{ at: now - 2000, botId: "a", steamId: "s1", kind: "429" },
		{ at: now, botId: "b", steamId: "s1", kind: "429" },
	];
	assert.equal(evaluateTrip(events, 1000, now), null);
	assert.equal(evaluateTrip(events, 5000, now).rule, "429");
});

// --- tripped behaviour, manual trip, re-arm, persisted state ---

test("nothing re-arms on its own: more time, more events, still tripped", () => {
	const { gate, clock } = openGate();
	gate.record(r429("b1"));
	gate.record(r429("b2"));
	clock.advance(24 * 60 * 60 * 1000);
	assert.equal(gate.record(refusal("b3", "s3")).justTripped, false, "already tripped");
	assert.equal(gate.isOpen(), false);
});

test("manual trip: immediate, once; the snapshot carries the reason", () => {
	const { gate } = openGate();
	assert.equal(gate.trip("testing the switch"), true);
	assert.equal(gate.trip("again"), false, "second trip is a no-op");
	const snap = gate.snapshot();
	assert.equal(snap.open, false);
	assert.equal(snap.tripped, true);
	assert.equal(snap.reason, "manual: testing the switch");
	assert.ok(snap.since);
});

test("re-arm reopens and forgets the window", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(r429("b1"));
	gate.record(r429("b2"));
	gate.rearm();
	assert.equal(gate.isOpen(), true);
	gate.record(refusal("b2", "s2"));
	gate.record(refusal("b3", "s2"));
	assert.equal(gate.isOpen(), true, "pre-rearm b1 refusal must not count");
});

test("a tripped state read from the backend is adopted as-is", () => {
	const gate = new RelayGate();
	const tripped = gate.load({
		tripped: true,
		reason: "relay refused 3 distinct bots",
		since: 123,
		events: [{ botId: "b1" }],
	});
	assert.equal(tripped, true);
	assert.equal(gate.isOpen(), false);
	assert.equal(gate.since, 123);
	assert.deepEqual(gate.snapshot().events, [{ botId: "b1" }]);
});

// --- dial budget ---

test("stack-wide dial budget: 12 per sliding minute, peek does not spend", () => {
	const { gate, clock } = openGate();
	for (let i = 0; i < 12; i++) assert.equal(gate.tryDial(), true, `dial ${i + 1}`);
	assert.equal(gate.tryDial({ consume: false }), false, "13th is over budget");
	assert.equal(gate.tryDial(), false);
	clock.advance(60 * 1000);
	assert.equal(gate.tryDial({ consume: false }), true, "the minute slid");
	assert.equal(gate.snapshot().dials.lastMinute, 0, "peek spent nothing");
});

// --- per-account socket cap ---

test("per-account socket cap: 2 slots, sticky, freed on release", () => {
	const { gate } = openGate();
	assert.equal(gate.claimSocket("b1", "s1"), true);
	assert.equal(gate.claimSocket("b2", "s1"), true);
	assert.equal(gate.accountBusy("b3", "s1"), true);
	assert.equal(gate.claimSocket("b3", "s1"), false, "third bot on the account is refused");
	assert.equal(gate.claimSocket("b1", "s1"), true, "a holder re-claims idempotently");
	assert.equal(gate.accountBusy("b1", "s1"), false, "a holder is never busy");
	assert.equal(gate.claimSocket("b4", "s2"), true, "other accounts unaffected");
	gate.releaseSocket("b1");
	assert.equal(gate.claimSocket("b3", "s1"), true, "a stop frees the slot");
	assert.deepEqual(gate.snapshot().sockets.perAccount, { s1: ["b2", "b3"], s2: ["b4"] });
});

// --- review fixes ---

test("F push/register budget: two independent pools of 20 per rolling hour", () => {
	const { gate, clock } = openGate();
	for (let i = 0; i < 20; i++) assert.equal(gate.tryPushRegister("link"), true, `link ${i + 1}`);
	assert.equal(gate.tryPushRegister("link", { consume: false }), false, "the link pool is spent");
	assert.equal(gate.tryPushRegister("link"), false);
	// Junk links can never starve the weekly refresh.
	for (let i = 0; i < 20; i++) assert.equal(gate.tryPushRegister("refresh"), true, `refresh ${i + 1}`);
	assert.equal(gate.tryPushRegister("refresh"), false);
	assert.deepEqual(gate.snapshot().pushRegister, {
		link: { lastHour: 20, maxPerHour: 20 },
		refresh: { lastHour: 20, maxPerHour: 20 },
	});
	clock.advance(60 * 60 * 1000);
	assert.equal(gate.tryPushRegister("link", { consume: false }), true, "the hour rolled");
	assert.equal(gate.snapshot().pushRegister.link.lastHour, 0, "a peek spends nothing");
	assert.equal(gate.tryPushRegister("history"), false, "an unknown pool is refused");
});

test("F RELAY_MAX_PUSH_REGISTER_PER_HOUR sets the PER-POOL value", () => {
	const { RelayGate: Gate } = require("./relayGate.js");
	const settings = gateSettingsFromEnv({ RELAY_MAX_PUSH_REGISTER_PER_HOUR: "3" });
	const gate = new Gate(settings);
	gate.load({ tripped: false });
	for (let i = 0; i < 3; i++) gate.tryPushRegister("link");
	assert.equal(gate.tryPushRegister("link"), false);
	assert.equal(gate.tryPushRegister("refresh"), true, "the other pool has its own 3");
});

test("#14 the user-facing detail never carries the trip reason", () => {
	const fresh = new RelayGate();
	assert.equal(fresh.userDetail(), "relay gate state not read from the backend yet");
	const { gate } = openGate();
	assert.equal(gate.userDetail(), null);
	gate.trip("bots a,b steam 76561198000000009 admin Nils");
	assert.equal(gate.userDetail(), "relay gate tripped");
	assert.match(gate.closedDetail(), /admin Nils/, "the admin detail keeps it");
});

test("#6 re-arm on an open gate changes nothing (the window is kept)", () => {
	const { gate } = openGate();
	gate.record(refusal("b1", "s1"));
	gate.record(refusal("b2", "s1"));
	assert.equal(gate.rearm(), false);
	gate.record(refusal("b3", "s2"));
	assert.equal(gate.isOpen(), false, "b1/b2 still counted: re-arming an open gate is no reset");
	assert.equal(gate.rearm(), true, "a tripped gate re-arms");
	assert.equal(gate.isOpen(), true);
});

// --- the camera allowance (docs/camera.md 4.3) ---

test("camera allowance: 2 bot sockets + 1 camera socket per account, pools never mix", () => {
	const { gate } = openGate();
	const cam = { extra: gate.maxCameraSocketsPerAccount };
	assert.equal(gate.maxCameraSocketsPerAccount, 1);
	assert.equal(gate.claimSocket("camera:b1", "s1", cam), true, "camera first, account empty");
	// The camera does not eat a bot slot.
	assert.equal(gate.claimSocket("b1", "s1"), true);
	assert.equal(gate.accountBusy("b2", "s1"), false);
	assert.equal(gate.claimSocket("b2", "s1"), true);
	assert.equal(gate.claimSocket("b3", "s1"), false, "bots' cap unchanged");
	// A second camera on the same account is over the allowance.
	assert.equal(gate.accountBusy("camera:b2", "s1", cam), true);
	assert.equal(gate.claimSocket("camera:b2", "s1", cam), false);
	assert.equal(gate.accountBusy("camera:b1", "s1", cam), false, "a holder is never busy");
	assert.equal(gate.claimSocket("camera:b1", "s1", cam), true, "idempotent");
	assert.equal(gate.claimSocket("camera:x", "s2", cam), true, "other accounts have their own");
	gate.releaseSocket("camera:b1");
	assert.equal(gate.claimSocket("camera:b2", "s1", cam), true, "release frees the camera slot");
	assert.deepEqual(gate.snapshot().sockets, {
		maxPerAccount: 2,
		maxCameraPerAccount: 1,
		perAccount: { s1: ["b1", "b2", "camera:b2"], s2: ["camera:x"] },
	});
});

test("camera allowance: full bot slots do not block a camera, and a camera never unblocks a bot", () => {
	const { gate } = openGate();
	gate.claimSocket("b1", "s1");
	gate.claimSocket("b2", "s1");
	assert.equal(gate.claimSocket("camera:b1", "s1", { extra: 1 }), true);
	gate.releaseSocket("camera:b1");
	assert.equal(gate.claimSocket("b3", "s1"), false, "releasing the camera frees no bot slot");
});

test("RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT sets the allowance; junk falls back to 1", () => {
	assert.equal(gateSettingsFromEnv({ RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT: "2" }).maxCameraSocketsPerAccount, 2);
	assert.equal(gateSettingsFromEnv({ RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT: "0" }).maxCameraSocketsPerAccount, 1);
	const gate = new RelayGate(gateSettingsFromEnv({ RELAY_MAX_CAMERA_SOCKETS_PER_ACCOUNT: "2" }));
	gate.load({ tripped: false });
	assert.equal(gate.claimSocket("camera:a", "s1", { extra: 2 }), true);
	assert.equal(gate.claimSocket("camera:b", "s1", { extra: 2 }), true);
	assert.equal(gate.claimSocket("camera:c", "s1", { extra: 2 }), false);
});
