const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	HIBERNATE_AFTER_MS,
	initHibernation,
	stepHibernation,
} = require("./hibernation.js");

const H24 = HIBERNATE_AFTER_MS;
const T0 = 1_000_000_000_000;

test("initHibernation: no stamp -> active with an unset clock", () => {
	for (const stamp of [null, undefined, 0, "garbage"]) {
		const s = initHibernation(stamp, T0);
		assert.deepEqual(s, { lastTeamOnlineAt: null, hibernating: false });
	}
});

test("initHibernation: fresh stamp -> active; stale stamp -> hibernated on boot", () => {
	const fresh = initHibernation(T0 - H24 + 60_000, T0);
	assert.equal(fresh.hibernating, false);
	assert.equal(fresh.lastTeamOnlineAt, T0 - H24 + 60_000);

	// A redeploy mid-hibernation must resume hibernated, not burn another 24h
	// of full-rate polling on a dead server.
	const stale = initHibernation(T0 - H24 - 1, T0);
	assert.equal(stale.hibernating, true);
});

test("step: first all-offline observation starts the clock instead of sleeping", () => {
	let s = initHibernation(null, T0);
	const r = stepHibernation(s, false, T0);
	assert.equal(r.event, null);
	assert.deepEqual(r.next, { lastTeamOnlineAt: T0, hibernating: false });

	// 24h from that first observation it sleeps.
	const later = stepHibernation(r.next, false, T0 + H24);
	assert.equal(later.event, "sleep");
	assert.equal(later.next.hibernating, true);
});

test("step: a teammate online refreshes the clock and never sleeps", () => {
	let s = { lastTeamOnlineAt: T0 - H24 * 2, hibernating: false };
	// Stale stamp, but someone IS online -> clock refreshes, no sleep.
	const r = stepHibernation(s, true, T0);
	assert.equal(r.event, null);
	assert.deepEqual(r.next, { lastTeamOnlineAt: T0, hibernating: false });
});

test("step: sleep fires exactly once, then stays hibernated silently", () => {
	let s = { lastTeamOnlineAt: T0, hibernating: false };
	assert.equal(stepHibernation(s, false, T0 + H24 - 1).event, null, "not due yet");

	const slept = stepHibernation(s, false, T0 + H24);
	assert.equal(slept.event, "sleep");

	// Further offline polls: hibernating, no repeat event.
	const again = stepHibernation(slept.next, false, T0 + H24 + 60_000);
	assert.equal(again.event, null);
	assert.equal(again.next.hibernating, true);
	// The clock stays frozen at the last-online time while asleep.
	assert.equal(again.next.lastTeamOnlineAt, T0);
});

test("step: wake fires once when a teammate returns, and the cycle can repeat", () => {
	const asleep = { lastTeamOnlineAt: T0, hibernating: true };
	const woke = stepHibernation(asleep, true, T0 + H24 * 3);
	assert.equal(woke.event, "wake");
	assert.deepEqual(woke.next, {
		lastTeamOnlineAt: T0 + H24 * 3,
		hibernating: false,
	});

	// Everyone leaves again: a fresh 24h has to pass before the next sleep.
	const off = stepHibernation(woke.next, false, T0 + H24 * 3 + 60_000);
	assert.equal(off.event, null);
	const resleep = stepHibernation(off.next, false, T0 + H24 * 4);
	assert.equal(resleep.event, "sleep");
});
