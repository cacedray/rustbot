// The camera hub: tickets, message validation and the browser websocket over
// a real loopback HTTP server. Sessions are stubs: nothing dials the relay.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const WebSocket = require("ws");
const { CameraHub, parseClientMessage, TICKET_TTL_MS } = require("./cameraHub.js");
const { CameraStore, makeMemoryFiles } = require("./cameraStore.js");

const quietLog = { info() {}, warn() {}, error() {}, debug() {}, child: () => quietLog };

function stubSession() {
	const s = {
		status: "idle",
		cameraId: null,
		viewers: new Set(),
		calls: [],
		isLive: () => s.status === "subscribed",
		stateBody: () => ({ status: s.status, controlFlags: 0, version: 0, viewers: [], log: [] }),
		join(v, o) {
			s.viewers.add(v);
			s.calls.push(["join", o]);
			s.status = "subscribed";
		},
		leave(v) {
			s.viewers.delete(v);
			s.calls.push(["leave"]);
		},
		input: (...a) => s.calls.push(["input", ...a]),
		scan: () => "not_turning",
		close: () => s.calls.push(["close"]),
		pauseForGate: () => s.calls.push(["pause"]),
	};
	return s;
}

function hub({ now } = {}) {
	let t = 1_000_000;
	const sessions = [];
	const h = new CameraHub({
		store: new CameraStore({ files: makeMemoryFiles() }),
		createSession: (botId, identity, emit) => {
			const s = stubSession();
			s.botId = botId;
			s.identity = identity;
			s.emit = emit;
			sessions.push(s);
			return s;
		},
		now: now || (() => t),
		log: quietLog,
	});
	return { h, sessions, advance: (ms) => (t += ms) };
}

const identity = { serverId: "g", steam: "765", token: "-5", name: "S", authToken: "secret" };

test("tickets: 32 random bytes, single use, 60s, bound to bot + user + identity", () => {
	const { h, advance } = hub();
	const a = h.issueTicket({ botId: "b1", user: "alice", identity });
	assert.equal(a.expiresInMs, TICKET_TTL_MS);
	assert.equal(Buffer.from(a.ticket, "base64url").length, 32);
	const got = h.redeemTicket(a.ticket);
	assert.equal(got.botId, "b1");
	assert.equal(got.user, "alice");
	assert.deepEqual(got.identity, identity);
	assert.equal(h.redeemTicket(a.ticket), null, "single use");
	const b = h.issueTicket({ botId: "b1", user: "alice", identity });
	advance(TICKET_TTL_MS);
	assert.equal(h.redeemTicket(b.ticket), null, "expired");
	assert.equal(h.redeemTicket("made-up"), null);
	assert.equal(h.redeemTicket(undefined), null);
	// The bot comes from the ticket, never from the browser: a ticket for b2
	// only ever opens b2.
	const c = h.issueTicket({ botId: "b2", user: "alice", identity });
	assert.equal(h.redeemTicket(c.ticket).botId, "b2");
	assert.equal(JSON.stringify(h.stats()).includes("secret"), false, "stats never carry a token");
});

test("protocol validation: only the contract's shapes pass", () => {
	const ok = (o) => parseClientMessage(JSON.stringify(o));
	assert.deepEqual(ok({ t: "connect", cameraId: " cam1 ", rays: true }).msg, { t: "connect", cameraId: "cam1", rays: true });
	assert.equal(ok({ t: "connect", cameraId: "" }).ok, false);
	assert.equal(ok({ t: "connect", cameraId: "x".repeat(65) }).ok, false);
	assert.equal(ok({ t: "connect", cameraId: "a", rays: "yes" }).ok, false);
	assert.deepEqual(ok({ t: "input", b: 2, x: 1.5, y: -1 }).msg, { t: "input", b: 2, x: 1.5, y: -1 });
	assert.deepEqual(ok({ t: "input" }).msg, { t: "input", b: 0, x: 0, y: 0 });
	assert.equal(ok({ t: "input", b: -1 }).ok, false);
	assert.equal(ok({ t: "input", b: 1.5 }).ok, false);
	assert.equal(ok({ t: "input", x: "1" }).ok, false);
	assert.equal(ok({ t: "cells", ids: [1, 2] }).ok, true);
	assert.equal(ok({ t: "cells", ids: Array.from({ length: 65 }, (_, i) => i) }).ok, false, "max 64");
	assert.equal(ok({ t: "cells", ids: [-1] }).ok, false);
	assert.equal(ok({ t: "cells", ids: ["1"] }).ok, false);
	assert.deepEqual(ok({ t: "forget", all: true }).msg, { t: "forget", all: true });
	assert.equal(ok({ t: "forget" }).ok, false);
	assert.equal(ok({ t: "ping" }).ok, true);
	assert.equal(ok({ t: "nope" }).ok, false);
	assert.equal(parseClientMessage("not json").ok, false);
	assert.equal(parseClientMessage("[1]").ok, false);
});

// A loopback server that routes /camera/stream upgrades to the hub, like RestHandler.
function serve(h) {
	const server = http.createServer((req, res) => res.end());
	server.on("upgrade", (req, socket, head) => h.handleUpgrade(req, socket, head));
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

function open(port, ticket) {
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/camera/stream?ticket=${encodeURIComponent(ticket)}`);
		const frames = [];
		ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
		ws.on("open", () => resolve({ ws, frames }));
		ws.on("unexpected-response", (_q, res) => resolve({ status: res.statusCode }));
		ws.on("error", () => {});
	});
}

const until = async (fn, ms = 2000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = fn();
		if (v) return v;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("timed out waiting");
};

test("websocket: 401 without a valid ticket; hello + index, ping, connect/input reach the session, 1009 over 16 KB", async () => {
	const { h, sessions } = hub({ now: Date.now });
	const { server, port } = await serve(h);
	try {
		assert.equal((await open(port, "bogus")).status, 401);
		const { ticket } = h.issueTicket({ botId: "b1", user: "alice", identity });
		const { ws, frames } = await open(port, ticket);
		assert.equal((await open(port, ticket)).status, 401, "the ticket was used");
		await until(() => frames.length >= 2);
		assert.deepEqual(frames[0], { t: "hello", botId: "b1", user: "alice", canControl: true });
		assert.deepEqual(frames[1], { t: "index", world: null });
		ws.send(JSON.stringify({ t: "ping" }));
		await until(() => frames.some((f) => f.t === "pong"));
		ws.send(JSON.stringify({ t: "input", b: 2 }));
		ws.send(JSON.stringify({ t: "connect", cameraId: "cam1", rays: true }));
		await until(() => sessions.length === 1 && sessions[0].calls.length);
		assert.deepEqual(sessions[0].calls[0], ["join", { cameraId: "cam1", rays: true }]);
		assert.deepEqual(sessions[0].identity, identity, "the session dials with the ticket's identity");
		ws.send(JSON.stringify({ t: "input", b: 2, x: 0, y: 0 }));
		await until(() => sessions[0].calls.some((c) => c[0] === "input"));
		assert.equal(sessions[0].calls.filter((c) => c[0] === "input").length, 1, "input before connect is ignored");
		ws.send(JSON.stringify({ t: "scan" }));
		await until(() => frames.some((f) => f.t === "error" && f.code === "not_turning"));
		ws.send("{bad");
		await until(() => frames.some((f) => f.t === "error" && f.code === "bad_request"));
		// Session events fan out by scope.
		sessions[0].emit("view", { fov: 65, ents: [] }, "joined");
		await until(() => frames.some((f) => f.t === "view"));
		assert.equal(h.stats().viewers, 1);
		const closed = new Promise((r) => ws.on("close", (code) => r(code)));
		ws.send("x".repeat(17 * 1024));
		assert.equal(await closed, 1009);
		await until(() => h.stats().viewers === 0);
		assert.ok(sessions[0].calls.some((c) => c[0] === "leave"), "a closed page leaves the session");
	} finally {
		server.close();
		await h.shutdown();
	}
});

test("cells and forget go through the store; forget re-sends the index to every viewer", async () => {
	const { h } = hub({ now: Date.now });
	await h.store.setWorld("b1", { levelUrl: "http://x/m.map", size: 4500 });
	await h.store.addView("b1", [{ id: "1", prefab: 5, p: [0, 0, 0] }]);
	const { server, port } = await serve(h);
	try {
		const a = await open(port, h.issueTicket({ botId: "b1", user: "a", identity }).ticket);
		const b = await open(port, h.issueTicket({ botId: "b1", user: "b", identity }).ticket);
		await until(() => a.frames.length >= 2 && b.frames.length >= 2);
		const id = Number(Object.keys(a.frames[1].cells)[0]);
		a.ws.send(JSON.stringify({ t: "cells", ids: [id, 9999] }));
		const cells = await until(() => a.frames.find((f) => f.t === "cells"));
		assert.equal(cells.cells.length, 1);
		assert.equal(cells.cells[0].ents[0].prefab, 5);
		a.ws.send(JSON.stringify({ t: "forget", all: true }));
		await until(() => b.frames.filter((f) => f.t === "index").length === 2);
		assert.deepEqual(b.frames.filter((f) => f.t === "index")[1].cells, {});
		a.ws.close();
		b.ws.close();
	} finally {
		server.close();
		await h.shutdown();
	}
});

test("a relay gate trip pauses every live session; changed deltas reach the page", async () => {
	const { h, sessions } = hub({ now: Date.now });
	const viewer = { botId: "b1", user: "a", identity, ws: { readyState: 1, bufferedAmount: 0, sent: [], send(f) { this.sent.push(JSON.parse(f)); }, on() {} } };
	h.viewers.set("b1", new Set([viewer]));
	await h.onMessage(viewer, JSON.stringify({ t: "connect", cameraId: "c" }));
	await h.store.setWorld("b1", { levelUrl: "http://x/m.map", size: 4500 });
	await h.store.addView("b1", [{ id: "1", prefab: 5, p: [0, 0, 0] }]);
	h.pushChanges();
	const changed = viewer.ws.sent.find((f) => f.t === "changed");
	assert.equal(Object.values(changed.cells)[0].n, 1);
	h.onRelayGateTripped();
	assert.deepEqual(sessions[0].calls.at(-1), ["pause"]);
	// A viewer 4 MB behind is dropped.
	viewer.ws.bufferedAmount = 5 * 1024 * 1024;
	viewer.ws.terminate = () => (viewer.terminated = true);
	h.send(viewer, { t: "pong" });
	assert.equal(viewer.terminated, true);
	assert.equal(h.stats().viewers, 0);
	await h.shutdown();
});

test("someone on the page who has not joined is not live: idle + who is watching; Disconnect tells the leaver at once", async () => {
	const { bystanderState } = require("./cameraHub.js");
	const live = { status: "subscribed", cameraId: "cam1", controlFlags: 10, version: 2, viewers: ["a"], log: ["x"] };
	assert.deepEqual(bystanderState(live), { status: "idle", controlFlags: 0, version: 0, viewers: [], log: ["x"], watching: { cameraId: "cam1", viewers: ["a"] } });
	const failed = { status: "error", error: "player_online", controlFlags: 0, version: 0, viewers: [], log: [] };
	assert.equal(bystanderState(failed), failed, "errors and idle pass through");

	const { h, sessions } = hub({ now: Date.now });
	const { server, port } = await serve(h);
	let a, b;
	try {
		a = await open(port, h.issueTicket({ botId: "b1", user: "a", identity }).ticket);
		b = await open(port, h.issueTicket({ botId: "b1", user: "b", identity }).ticket);
		await until(() => a.frames.some((f) => f.t === "state") && b.frames.some((f) => f.t === "state"));
		a.ws.send(JSON.stringify({ t: "connect", cameraId: "cam1" }));
		await until(() => sessions.length === 1 && sessions[0].viewers.size === 1);
		a.frames.length = 0;
		b.frames.length = 0;
		sessions[0].emit("state", live, "all");
		await until(() => a.frames.length && b.frames.length);
		assert.equal(a.frames[0].status, "subscribed");
		assert.equal(b.frames[0].status, "idle");
		assert.deepEqual(b.frames[0].watching, { cameraId: "cam1", viewers: ["a"] });
		a.frames.length = 0;
		sessions[0].stateBody = () => live;
		a.ws.send(JSON.stringify({ t: "disconnect" }));
		const told = await until(() => a.frames.find((f) => f.t === "state"));
		assert.equal(told.status, "idle", "the leaver's page stops saying LIVE without waiting for the session");
		assert.deepEqual(sessions[0].calls.at(-1), ["leave"]);
	} finally {
		for (const c of [a, b]) if (c && c.ws) c.ws.terminate();
		h.shutdown();
		server.close();
	}
});
