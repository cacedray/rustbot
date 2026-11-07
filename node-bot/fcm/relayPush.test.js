// Pairing pushes from servers on the 2026-11-06 hotfix carry NO ip/port: body
// keys id,name,desc,img,logo,url,playerId,playerToken,type, where `id` is the
// relay server id (docs/rustplus-relay.md sections 1 and 9). Older servers
// sent ip/port as well. Both shapes must reach the backend with what it needs.

const test = require("node:test");
const assert = require("node:assert/strict");
const FCMListener = require("./FCMListener.js");
const { serverPairingFromPush } = FCMListener;
const { fcmRouteQuery } = require("../rest/RestHandler.js");

const GUID = "0a1b2c3d-1111-2222-3333-444455556666";

// Measured key set from an updated server.
const relayOnlyBody = {
	id: GUID,
	name: "[EU] Facepunch Premium 1",
	desc: "x",
	img: "",
	logo: "",
	url: "",
	playerId: "76561198000000001",
	playerToken: "-123456",
	type: "server",
};
const legacyBody = { ...relayOnlyBody, ip: "1.2.3.4", port: "28082" };

function makeListener() {
	const calls = { server: [], entity: [], alarm: [] };
	const listener = new FCMListener({
		setFCMListener() {},
		addBotFromFCM: (ip, port, steam, token, userId, relay) =>
			calls.server.push({ ip, port, steam, token, userId, relay }),
		handleEntityPairing: (body, userId, stale) => calls.entity.push({ body, stale }),
		sendAlarm: (title, message, body) => calls.alarm.push(body),
	});
	return { listener, calls };
}

const push = (channel, body) => ({
	sent: String(Date.now() - 1000),
	appData: [
		{ key: "gcm.notification.android_channel_id", value: channel },
		{ key: "title", value: "t" },
		{ key: "message", value: "m" },
		{ key: "body", value: JSON.stringify(body) },
	],
});

test("server pairing WITHOUT ip/port reaches the backend with serverId + name", () => {
	const { listener, calls } = makeListener();
	listener.handleFCMEvents(push("pairing", relayOnlyBody), "u1");
	assert.equal(calls.server.length, 1);
	const c = calls.server[0];
	assert.equal(c.ip, undefined);
	assert.equal(c.port, undefined);
	assert.equal(c.steam, "76561198000000001");
	assert.equal(c.token, "-123456");
	assert.deepEqual(c.relay, { serverId: GUID, name: "[EU] Facepunch Premium 1" });
});

test("server pairing WITH ip/port passes both the address and the relay id", () => {
	const { listener, calls } = makeListener();
	listener.handleFCMEvents(push("pairing", legacyBody), "u1");
	const c = calls.server[0];
	assert.equal(c.ip, "1.2.3.4");
	assert.equal(c.port, "28082");
	assert.equal(c.relay.serverId, GUID);
});

test("a very old push with ip/port but no id still works (direct route)", () => {
	const { listener, calls } = makeListener();
	const { id, ...noId } = legacyBody;
	listener.handleFCMEvents(push("pairing", noId), "u1");
	assert.equal(calls.server[0].ip, "1.2.3.4");
	assert.equal(calls.server[0].relay.serverId, null);
});

test("a server pairing with neither an id nor an ip is dropped, not sent", () => {
	const { listener, calls } = makeListener();
	const { id, ...nothing } = relayOnlyBody;
	listener.handleFCMEvents(push("pairing", nothing), "u1");
	assert.deepEqual(calls.server, []);
});

test("serverPairingFromPush: shapes", () => {
	assert.equal(serverPairingFromPush({}), null);
	assert.equal(serverPairingFromPush({ ip: "1.2.3.4" }), null, "ip without port and no id");
	assert.deepEqual(serverPairingFromPush(relayOnlyBody), {
		serverId: GUID,
		name: "[EU] Facepunch Premium 1",
		ip: undefined,
		port: undefined,
		playerId: "76561198000000001",
		playerToken: "-123456",
	});
});

test("entity pairings without ip/port are still routed (by the body's id)", () => {
	const { listener, calls } = makeListener();
	const entity = { ...relayOnlyBody, entityId: "555", entityType: "1", entityName: "Switch" };
	listener.handleFCMEvents(push("pairing", entity), "u1");
	assert.equal(calls.entity.length, 1);
	assert.equal(calls.entity[0].body.id, GUID);
	assert.deepEqual(calls.server, [], "an entity pairing is never a server pairing");
});

test("routing query: serverId first, then ip(+port); never both absent", () => {
	assert.equal(
		fcmRouteQuery({ id: GUID }, "u1"),
		`serverId=${GUID}&userId=u1`,
	);
	assert.equal(
		fcmRouteQuery({ id: GUID, ip: "1.2.3.4", port: "28082" }, "u1"),
		`serverId=${GUID}&serverIp=1.2.3.4&serverPort=28082&userId=u1`,
	);
	assert.equal(fcmRouteQuery({ ip: "1.2.3.4" }, "u1"), "serverIp=1.2.3.4&userId=u1");
	assert.equal(fcmRouteQuery({ port: "28082" }, "u1"), null, "a port alone is no address");
	assert.equal(fcmRouteQuery({}, "u1"), null);
});

test("RestHandler sends the routing query and rejects a push with no server", async () => {
	const RestHandler = require("../rest/RestHandler.js");
	const paths = [];
	const fake = {
		mustData: (method, path) => {
			paths.push(path);
			return Promise.resolve("bot-1");
		},
	};
	const get = RestHandler.prototype.getBotIdbyServerIpAndUserId;
	assert.equal(await get.call(fake, { id: GUID }, "u1"), "bot-1");
	assert.deepEqual(paths, [`/bots/getIdByServerAndUserId?serverId=${GUID}&userId=u1`]);
	await assert.rejects(get.call(fake, {}, "u1"));
});

test("addBotFromFCM body: serverId/name, and no empty ip/port fields", async () => {
	const RestHandler = require("../rest/RestHandler.js");
	const sent = [];
	const fake = {
		tryBool: (method, path, body) => {
			sent.push({ path, body });
			return Promise.resolve(true);
		},
	};
	const add = RestHandler.prototype.addBotFromFCM;
	await add.call(fake, undefined, undefined, "76", "-5", "u1", { serverId: GUID, name: "S" });
	await add.call(fake, "1.2.3.4", "28082", "76", "-5", "u1", { serverId: GUID });
	assert.deepEqual(sent[0], {
		path: "/bots/newFromFCM?userId=u1",
		body: { steam: "76", token: "-5", serverId: GUID, name: "S" },
	});
	assert.deepEqual(sent[1].body, {
		steam: "76",
		token: "-5",
		ip: "1.2.3.4",
		port: "28082",
		serverId: GUID,
	});
});
