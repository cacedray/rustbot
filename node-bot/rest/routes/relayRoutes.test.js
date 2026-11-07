// The REST half of the relay migration (docs/rustplus-relay.md section 7):
// what the backend may send node-bot and what it gets back. Served on an
// ephemeral port with a recording stub manager, like discord.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const addBotsRoute = require("./bots.js");
const addUserRoute = require("./user.js");
const addRelayRoute = require("./relay.js");
const { parseStartBody } = addBotsRoute;

function serve(botManager) {
	const app = express();
	app.use(express.json());
	app.use("/bots", addBotsRoute(botManager));
	app.use("/user", addUserRoute(botManager));
	app.use("/relay", addRelayRoute(botManager));
	return new Promise((resolve) => {
		const server = app.listen(0, "127.0.0.1", () =>
			resolve({ server, port: server.address().port }),
		);
	});
}

async function call(port, method, path, body) {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}

const GUID = "0a1b2c3d-1111-2222-3333-444455556666";
const base = { id: "bot1", steam: "76561198000000001", token: "-5" };

// --- POST /bots/start validation ---

test("parseStartBody: serverId alone is enough, ip/port may be null", () => {
	const r = parseStartBody({ ...base, ip: null, port: null, serverId: GUID, name: "S", authToken: "a.b" });
	assert.equal(r.ok, true);
	assert.equal(r.start.serverId, GUID);
	assert.equal(r.start.ip, null);
	assert.equal(r.start.name, "S");
	assert.equal(r.start.authToken, "a.b");
});

test("parseStartBody: legacy ip+port still works without serverId", () => {
	const r = parseStartBody({ ...base, ip: "1.2.3.4", port: "28082" });
	assert.equal(r.ok, true);
	assert.equal(r.start.serverId, null);
	assert.equal(r.start.authToken, undefined, "absent (older backend): say nothing");
	assert.equal(parseStartBody({ ...base, serverId: GUID, authToken: null }).start.authToken, null);
	assert.equal(parseStartBody({ ...base, serverId: GUID, authToken: "" }).start.authToken, null);
});

test("parseStartBody: neither serverId nor ip+port is a 400", () => {
	assert.equal(parseStartBody({ ...base }).ok, false);
	assert.equal(parseStartBody({ ...base, ip: "1.2.3.4" }).ok, false, "ip without port");
	assert.equal(parseStartBody({ ...base, serverId: "  " }).ok, false, "blank serverId");
	assert.equal(parseStartBody({ ...base, serverId: "x".repeat(200) }).ok, false);
	assert.equal(parseStartBody({ serverId: GUID }).ok, false, "id/steam/token still required");
	assert.equal(parseStartBody(undefined).ok, false);
});

test("POST /bots/start hands serverId/name/authToken to startServer", async () => {
	const starts = [];
	const { server, port } = await serve({
		startServer: (...args) => starts.push(args),
	});
	try {
		const ok = await call(port, "POST", "/bots/start?origin=restore", {
			...base,
			ip: null,
			port: null,
			serverId: GUID,
			name: "S",
			authToken: "a.b",
			teamTimesEnabled: true,
		});
		assert.equal(ok.status, 200);
		const args = starts[0];
		assert.equal(args[0], "bot1");
		assert.equal(args[1], null, "ip");
		assert.equal(args[2], null, "port");
		assert.equal(args[6], true, "teamTimesEnabled stays in its slot");
		assert.equal(args[9], "restore", "origin");
		assert.deepEqual(args[10], { serverId: GUID, name: "S", authToken: "a.b" });

		const bad = await call(port, "POST", "/bots/start", { ...base });
		assert.equal(bad.status, 400);
		assert.equal(starts.length, 1, "a 400 starts nothing");
	} finally {
		server.close();
	}
});

test("GET /bots/connections passes the manager's map through", async () => {
	const conns = {
		bot1: { state: "relink_needed", route: "relay", since: 1, detail: "x", serverStatus: null },
	};
	const { server, port } = await serve({ getConnections: () => conns });
	try {
		const r = await call(port, "GET", "/bots/connections");
		assert.deepEqual(r.body, conns);
	} finally {
		server.close();
	}
});

// --- /user ---

test("POST /user/authToken {token, botIds}: passed to the manager, its answer returned", async () => {
	const seen = [];
	const { server, port } = await serve({
		applyAuthToken: (token, botIds) => {
			seen.push({ token, botIds });
			return token === "good.tok"
				? { ok: true, steamId: "765", applied: botIds || [], skipped: [] }
				: { ok: false, steamId: null, applied: [], skipped: [] };
		},
	});
	try {
		const ok = await call(port, "POST", "/user/authToken", { token: "good.tok", botIds: ["b1", "b2"] });
		assert.deepEqual(ok, {
			status: 200,
			body: { ok: true, steamId: "765", applied: ["b1", "b2"], skipped: [] },
		});
		// No botIds: accepted, applied to no bot.
		const none = await call(port, "POST", "/user/authToken", { token: "good.tok" });
		assert.equal(none.status, 200);
		assert.deepEqual(none.body.applied, []);
		assert.deepEqual(seen[1], { token: "good.tok", botIds: undefined });
		assert.equal((await call(port, "POST", "/user/authToken", { token: "junk", botIds: [] })).status, 400);
		assert.equal((await call(port, "POST", "/user/authToken", {})).status, 400);
		assert.equal(
			(await call(port, "POST", "/user/authToken", { token: "good.tok", botIds: "b1" })).status,
			400,
			"botIds must be an array",
		);
		assert.equal(
			(await call(port, "POST", "/user/authToken", { token: "good.tok", botIds: [1, ""] })).status,
			400,
			"of non-empty string ids",
		);
	} finally {
		server.close();
	}
});

test("POST /user/refreshAuthToken answers with the manager's status + body", async () => {
	const answers = [
		{ status: 200, body: { token: "new.tok" } },
		{ status: 409, body: { error: "device_mismatch" } },
		{ status: 503, body: { error: "gate_closed" } },
	];
	const asked = [];
	const { server, port } = await serve({
		refreshAuthToken: async (body) => {
			asked.push(body);
			return answers.shift();
		},
	});
	try {
		const body = { authToken: "a.b", expoPushToken: "ExponentPushToken[x]", deviceId: "rustplus-mono" };
		assert.deepEqual(await call(port, "POST", "/user/refreshAuthToken", body), {
			status: 200,
			body: { token: "new.tok" },
		});
		assert.equal((await call(port, "POST", "/user/refreshAuthToken", body)).status, 409);
		assert.deepEqual(await call(port, "POST", "/user/refreshAuthToken", body), {
			status: 503,
			body: { error: "gate_closed" },
		});
		assert.deepEqual(asked[0], body);
	} finally {
		server.close();
	}
});

test("POST /user/fcmRegister passes authToken + userId through and answers the manager's status", async () => {
	const asked = [];
	const answers = [
		{ status: 503, body: { error: "gate_closed" } },
		{ status: 429, body: { error: "budget" } },
		{ status: 200, body: { device_id: "rustplus-mono" } },
		{ status: 500, body: { error: "fcm register failed" }, error: new Error("x") },
	];
	const { server, port } = await serve({
		linkRustPlus: async (authToken, userId) => {
			asked.push([authToken, userId]);
			return answers.shift();
		},
	});
	try {
		const body = { authToken: "a.b", userId: "u1" };
		assert.deepEqual(await call(port, "POST", "/user/fcmRegister", body), {
			status: 503,
			body: { error: "gate_closed" },
		});
		assert.deepEqual(await call(port, "POST", "/user/fcmRegister", body), {
			status: 429,
			body: { error: "budget" },
		});
		assert.equal((await call(port, "POST", "/user/fcmRegister", body)).status, 200);
		assert.deepEqual(await call(port, "POST", "/user/fcmRegister", { authToken: "a.b" }), {
			status: 500,
			body: { error: "fcm register failed" },
		});
		assert.deepEqual(asked[0], ["a.b", "u1"]);
		assert.deepEqual(asked[3], ["a.b", undefined]);
		assert.equal((await call(port, "POST", "/user/fcmRegister", {})).status, 400);
	} finally {
		server.close();
	}
});

test("POST /user/fcmListen no longer takes tokens (they are per bot, delivered with botIds)", async () => {
	const listened = [];
	const { server, port } = await serve({
		fcmListen: async (...args) => (listened.push(args), true),
		applyAuthToken: () => assert.fail("fcmListen must not apply tokens"),
	});
	try {
		const r = await call(port, "POST", "/user/fcmListen", {
			androidId: "1",
			securityToken: "2",
			userId: "u1",
			desired: "on",
			rustplus_auth_token: "acct.tok",
		});
		assert.deepEqual(r, { status: 200, body: { state: "on" } });
		assert.equal(listened.length, 1);
	} finally {
		server.close();
	}
});

// --- /relay ---

test("relay routes: gate snapshot, trip with a bounded reason, rearm", async () => {
	const calls = [];
	const { server, port } = await serve({
		relayGateSnapshot: () => ({ open: true }),
		tripRelayGate: (reason) => {
			calls.push(["trip", reason]);
			return { open: false, reason: `manual: ${reason}` };
		},
		rearmRelayGate: () => {
			calls.push(["rearm"]);
			return { open: true };
		},
	});
	try {
		assert.deepEqual((await call(port, "GET", "/relay/gate")).body, { open: true });
		const t = await call(port, "POST", "/relay/trip", { reason: "  testing\nthe   switch " });
		assert.equal(t.body.open, false);
		await call(port, "POST", "/relay/trip", {});
		await call(port, "POST", "/relay/rearm");
		assert.deepEqual(calls, [
			["trip", "testing the switch"],
			["trip", "manual trip"],
			["rearm"],
		]);
	} finally {
		server.close();
	}
});

// --- review #15: a bot with no live socket answers 409, never a 500 ---

test("web chat and dashboard toggles answer 409 'bot not connected'", async () => {
	const { server, port } = await serve({
		webChat: () => "not_connected",
		isBotConnected: (botId) => (botId === "up" ? true : botId === "down" ? false : null),
		setDeviceValueFromWeb: async () => true,
		setGroupValueFromWeb: async () => true,
	});
	try {
		assert.deepEqual(await call(port, "POST", "/bots/webChat", { botId: "down", message: "!pop" }), {
			status: 409,
			body: { error: "bot not connected" },
		});
		assert.equal((await call(port, "POST", "/bots/toggleDevice", { botId: "down", entityId: "1", value: true })).status, 409);
		assert.equal((await call(port, "POST", "/bots/toggleGroup", { botId: "down", groupName: "g", value: true })).status, 409);
		assert.deepEqual(await call(port, "POST", "/bots/toggleDevice", { botId: "up", entityId: "1", value: true }), {
			status: 200,
			body: { success: true },
		});
		// Not running at all keeps the old answer (the manager says false).
		assert.equal((await call(port, "POST", "/bots/toggleDevice", { botId: "gone", entityId: "1" })).status, 200);
	} finally {
		server.close();
	}
});

test("the Discord bridge routes answer 409 for a bot with no live socket", async () => {
	const addDiscordRoute = require("./discord.js");
	const app = express();
	app.use(express.json());
	app.use(
		"/discord",
		addDiscordRoute({
			handleDiscordCommand: () => "not_connected",
			relayDiscordChat: () => "not_connected",
		}),
	);
	const server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const port = server.address().port;
	try {
		assert.deepEqual(await call(port, "POST", "/discord/command", { channelId: "c", command: "!pop" }), {
			status: 409,
			body: { ok: false, error: "bot not connected" },
		});
		assert.equal((await call(port, "POST", "/discord/chat", { channelId: "c", text: "hi" })).status, 409);
	} finally {
		server.close();
	}
});
