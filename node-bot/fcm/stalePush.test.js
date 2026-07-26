const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	pushSentAtMs,
	classifyPushAge,
	PAIRING_STALE_MS,
	ALARM_STALE_MS,
} = require("./stalePush.js");
const FCMListener = require("./FCMListener.js");

// --- the pure age classification ---

test("pushSentAtMs normalizes ms strings, second stamps, and garbage", () => {
	assert.equal(pushSentAtMs("1753500000000"), 1753500000000, "ms kept as ms");
	assert.equal(pushSentAtMs("1753500000"), 1753500000000, "seconds -> ms");
	assert.equal(pushSentAtMs(1753500000000), 1753500000000, "numbers work too");
	assert.equal(pushSentAtMs("0"), null);
	assert.equal(pushSentAtMs(undefined), null);
	assert.equal(pushSentAtMs("not-a-stamp"), null);
});

test("classifyPushAge: pairing and alarm windows are asymmetric", () => {
	const now = 1753500000000;
	const at = (ageMs) => classifyPushAge(String(now - ageMs), now);

	const fresh = at(3 * 1000);
	assert.deepEqual([fresh.pairingStale, fresh.alarmStale], [false, false]);

	const fiveMin = at(5 * 60 * 1000);
	assert.equal(fiveMin.pairingStale, false, "5 min old pairing is still usable");
	assert.equal(fiveMin.alarmStale, true, "5 min old raid alert is old news");

	const old = at(PAIRING_STALE_MS + 1000);
	assert.deepEqual([old.pairingStale, old.alarmStale], [true, true]);

	// No stamp -> fail OPEN (treated fresh) rather than dropping real pushes.
	const unknown = classifyPushAge(undefined, now);
	assert.deepEqual(
		[unknown.ageMs, unknown.pairingStale, unknown.alarmStale],
		[null, false, false],
	);
});

// --- routing through handleFCMEvents with a recording botmanager ---

function makeListener() {
	const calls = { entity: [], server: [], alarm: [] };
	const listener = new FCMListener({
		setFCMListener() {},
		handleEntityPairing: (body, userId, stale) =>
			calls.entity.push({ id: body.entityId, stale: !!stale }),
		addBotFromFCM: (ip, port, steam, token, userId) =>
			calls.server.push({ ip, userId }),
		sendAlarm: (title) => calls.alarm.push(title),
	});
	return { listener, calls };
}

const push = (channel, body, ageMs) => ({
	sent: String(Date.now() - ageMs),
	appData: [
		{ key: "gcm.notification.android_channel_id", value: channel },
		{ key: "title", value: "t" },
		{ key: "message", value: "m" },
		{ key: "body", value: JSON.stringify(body) },
	],
});

const entityBody = (type, id) => ({
	ip: "1.2.3.4",
	port: "28082",
	entityId: id,
	entityType: String(type),
});
const serverBody = { ip: "1.2.3.4", port: "28082", playerId: "76", playerToken: "-5" };

test("fresh pushes route exactly as before", () => {
	const { listener, calls } = makeListener();
	listener.handleFCMEvents(push("pairing", entityBody(1, "111"), 2000), "u1");
	listener.handleFCMEvents(push("pairing", serverBody, 2000), "u1");
	listener.handleFCMEvents(push("alarm", serverBody, 2000), "u1");
	assert.deepEqual(calls.entity, [{ id: "111", stale: false }]);
	assert.deepEqual(calls.server, [{ ip: "1.2.3.4", userId: "u1" }]);
	assert.equal(calls.alarm.length, 1);
});

test("stale replays are dropped: switch/monitor/server pairings and raid alerts", () => {
	const { listener, calls } = makeListener();
	const old = PAIRING_STALE_MS + 60 * 1000;
	listener.handleFCMEvents(push("pairing", entityBody(1, "111"), old), "u1");
	listener.handleFCMEvents(push("pairing", entityBody(3, "333"), old), "u1");
	listener.handleFCMEvents(push("pairing", serverBody, old), "u1");
	listener.handleFCMEvents(push("alarm", serverBody, ALARM_STALE_MS + 1000), "u1");
	assert.deepEqual(calls.entity, [], "no stale entity pairing forwarded");
	assert.deepEqual(calls.server, [], "no stale server pairing forwarded");
	assert.deepEqual(calls.alarm, [], "no stale raid alert re-announced");
});

test("a stale Smart Alarm pairing still flows through, flagged stale", () => {
	const { listener, calls } = makeListener();
	listener.handleFCMEvents(
		push("pairing", entityBody(2, "555"), PAIRING_STALE_MS + 60 * 1000),
		"u1",
	);
	assert.deepEqual(calls.entity, [{ id: "555", stale: true }]);
});

test("a push without a sent stamp is treated as fresh (fail open)", () => {
	const { listener, calls } = makeListener();
	const data = push("pairing", entityBody(1, "111"), 0);
	delete data.sent;
	listener.handleFCMEvents(data, "u1");
	assert.deepEqual(calls.entity, [{ id: "111", stale: false }]);
});
