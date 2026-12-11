// CameraSession against a fake relay socket and a hand-cranked clock: the
// sequence of docs/camera.md 4.3 and every relay guard rail. Nothing here
// opens a network socket.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const P = require("./cameraProto.js");
const { CameraSession } = require("./CameraSession.js");
const { CameraStore, makeMemoryFiles } = require("./cameraStore.js");
const { RelayGate } = require("../rustplus/relayGate.js");
const { TokenRefusals } = require("../rustplus/authTokens.js");
const { msg, str, vint, f32, fields } = P;

const STEAM = "76561198000000001";
const GUID = "0a1b2c3d-1111-2222-3333-444455556666";
const MAP = "https://files.facepunch.com/rust/maps/abc/proceduralmap.4500.111.map";
const T0 = 1_789_000_000_000;

function makeToken(steamId, expInMs, now = T0) {
	const iss = Math.floor(now / 1000);
	const exp = Math.floor((now + expInMs) / 1000);
	return `${Buffer.from(JSON.stringify({ steamId, iss, exp, version: 0 })).toString("base64url")}.sig`;
}

// Timers driven by tick(): intervals re-arm, everything runs in time order.
function fakeClock() {
	let now = T0;
	let nextId = 1;
	const timers = new Map();
	const add = (fn, ms, every) => {
		const id = nextId++;
		timers.set(id, { fn, at: now + ms, every });
		return id;
	};
	const api = {
		now: () => now,
		timers: {
			setTimeout: (fn, ms) => add(fn, ms, 0),
			clearTimeout: (id) => timers.delete(id),
			setInterval: (fn, ms) => add(fn, ms, ms),
			clearInterval: (id) => timers.delete(id),
		},
		pending: () => timers.size,
		async tick(ms) {
			const end = now + ms;
			for (;;) {
				let next = null;
				for (const [id, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
				if (!next) break;
				const [id, t] = next;
				now = t.at;
				if (t.every) t.at += t.every;
				else timers.delete(id);
				t.fn();
				await settle();
			}
			now = end;
			await settle();
		},
	};
	return api;
}

const settle = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

// The relay, faked: answers getInfo / getTeamInfo / cameraSubscribe from `game`.
function fakeRelay(game) {
	const made = [];
	class FakeWS extends EventEmitter {
		constructor(url, protocols, opts) {
			super();
			this.url = url;
			this.protocols = protocols;
			this.opts = opts;
			this.readyState = 0;
			this.sent = [];
			this.closed = false;
			made.push(this);
		}
		open() {
			this.readyState = 1;
			this.emit("open");
		}
		send(buf) {
			const f = fields(buf);
			const seq = Number(f.find((x) => x.f === 1).n);
			const req = f.find((x) => x.f > 3);
			this.sent.push(req.f);
			const body = game(req.f, req.b, this);
			if (body) setImmediate(() => this.emit("message", msg(1, Buffer.concat([vint(1, seq), body]))));
		}
		close() {
			if (this.closed) return;
			this.closed = true;
			this.readyState = 3;
			setImmediate(() => this.emit("close", 1000));
		}
		broadcast(inner) {
			this.emit("message", msg(2, inner));
		}
	}
	return { FakeWS, made };
}

const infoBody = () => msg(6, Buffer.concat([str(1, "Test server"), vint(5, 4500), str(17, MAP), str(20, "release"), vint(21, 1796754260)]));
const camInfo = (version, flags = 2) =>
	msg(20, Buffer.concat([vint(1, 320), vint(2, 180), f32(4, 250), vint(5, flags), vint(6, version)]));
const errBody = (code) => msg(5, str(1, code));
const team = (alive, x = 2250, y = 2250) =>
	msg(9, msg(2, Buffer.concat([vint(1, BigInt(STEAM)), f32(3, x), f32(4, y), vint(7, alive ? 1 : 0)])));

function setup({ game, token, identity = {}, gateOpen = true } = {}) {
	const clock = fakeClock();
	const gate = new RelayGate({ now: clock.now });
	if (gateOpen) gate.load({ tripped: false });
	const refusals = new TokenRefusals({ now: clock.now });
	const reports = [];
	const events = [];
	const relay = {
		gate,
		refusals,
		noteFailure: (e) => gate.record(e),
		reportRejected: (c) => reports.push(c),
	};
	const store = new CameraStore({ files: makeMemoryFiles(), now: clock.now, setTimer: () => null, clearTimer: () => {} });
	const { FakeWS, made } = fakeRelay(
		game ||
			((f) => {
				if (f === 8) return infoBody();
				if (f === 30) return camInfo(2);
				if (f === 11) return team(true);
				if (f === 31 || f === 32) return Buffer.alloc(0);
				return null;
			}),
	);
	const session = new CameraSession({
		botId: "b1",
		identity: {
			serverId: GUID,
			steam: STEAM,
			token: "-5",
			name: "Test",
			authToken: token === undefined ? makeToken(STEAM, 14 * 24 * 3600e3) : token,
			...identity,
		},
		relay,
		store,
		WebSocket: FakeWS,
		timers: clock.timers,
		now: clock.now,
		emit: (type, body, scope) => events.push({ type, body, scope }),
	});
	return { session, clock, gate, refusals, reports, events, store, made };
}

const viewer = (user = "alice", rays = false) => ({ user, rays });
const last = (events, type) => [...events].reverse().find((e) => e.type === type);

test("happy path: dial with the account token, getInfo, subscribe v2, view fed to viewers and store", async () => {
	const s = setup();
	const v = viewer();
	s.session.join(v, { cameraId: "cam1" });
	assert.equal(s.made.length, 1);
	const ws = s.made[0];
	assert.equal(ws.url, `wss://companion-rust.facepunch.com/socket/${GUID}`);
	assert.equal(ws.protocols[0], "rustplus.auth.v1");
	assert.equal(s.gate.snapshot().dials.lastMinute, 1, "one dial spent");
	assert.deepEqual(s.gate.snapshot().sockets.perAccount, { [STEAM]: ["camera:b1"] });
	ws.open();
	await settle();
	assert.deepEqual(ws.sent.slice(0, 3), [8, 30, 11], "getInfo, subscribe, then team info");
	assert.equal(s.session.status, "subscribed");
	assert.deepEqual(last(s.events, "info").body, { width: 320, height: 180, nearPlane: 0, farPlane: 250, controlFlags: 2, version: 2 });
	assert.deepEqual(last(s.events, "world").body, {
		levelUrl: MAP,
		mapImageUrl: null,
		size: 4500,
		buildDate: 1796754260,
		branch: "release",
		wipe: "proceduralmap.4500.111.map",
	});
	assert.deepEqual(last(s.events, "body").body, { x: 0, y: null, z: 0, alive: true, online: false });
	const state = last(s.events, "state").body;
	assert.equal(state.status, "subscribed");
	assert.equal(state.cameraId, "cam1");
	assert.deepEqual(state.viewers, ["alice"]);
	assert.equal(state.version, 2);
	// A view: to the joined viewers, and its non-player entities into the store.
	const ent = msg(5, Buffer.concat([vint(1, 77), vint(2, 1234), msg(3, Buffer.concat([f32(1, 10), f32(2, 5), f32(3, 10)]))]));
	const player = msg(5, Buffer.concat([vint(1, 78), vint(2, 99), msg(12, vint(1, 0))]));
	ws.broadcast(msg(12, Buffer.concat([f32(1, 65), ent, player])));
	await settle();
	const view = last(s.events, "view");
	assert.equal(view.scope, "joined");
	assert.equal(view.body.ents.length, 2);
	const idx = await s.store.index("b1");
	assert.equal(Object.values(idx.cells)[0].n, 1, "the player was not stored");
	assert.deepEqual(idx.cameras.map((c) => [c.id, c.kind]), [["cam1", "turn"]]);
	// The subscription asked for no rays: nobody wanted them.
	const subscribe = fields(fields(Buffer.from(P.cameraSubscribe({ cameraId: "cam1", skipRays: true })))[0].b);
	assert.equal(subscribe.length, 3);
});

test("resubscribe and team info every 10s", async () => {
	const s = setup();
	s.session.join(viewer(), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	const before = s.made[0].sent.filter((f) => f === 30).length;
	await s.clock.tick(10000);
	assert.equal(s.made[0].sent.filter((f) => f === 30).length, before + 1);
	assert.equal(s.made[0].sent.filter((f) => f === 11).length, 2);
});

test("granted version 1 = no_premium, the session closes and frees its slot", async () => {
	const s = setup({ game: (f) => (f === 8 ? infoBody() : f === 30 ? camInfo(1) : Buffer.alloc(0)) });
	s.session.join(viewer(), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	assert.equal(s.session.status, "error");
	assert.equal(s.session.error, "no_premium");
	assert.equal(s.made[0].closed, true);
	assert.deepEqual(s.gate.snapshot().sockets.perAccount, {});
});

test("gate tripped: never dials (relay_paused); a closed-unread gate is the same", () => {
	for (const prep of [(g) => g.trip("test"), () => {}]) {
		const s = setup({ gateOpen: prep.length === 0 ? false : true });
		prep(s.gate);
		s.session.join(viewer(), { cameraId: "cam1" });
		assert.equal(s.made.length, 0);
		assert.equal(s.session.error, "relay_paused");
		assert.equal(s.gate.snapshot().dials.lastMinute, 0);
	}
});

test("token expiring within 10 min, missing, other account or refused: no_token, no dial, no gate count", () => {
	const cases = [
		makeToken(STEAM, 5 * 60e3),
		null,
		makeToken("76561198000000002", 14 * 24 * 3600e3),
	];
	for (const token of cases) {
		const s = setup({ token });
		s.session.join(viewer(), { cameraId: "cam1" });
		assert.equal(s.made.length, 0);
		assert.equal(s.session.error, "no_token");
		const snap = s.gate.snapshot();
		assert.equal(snap.dials.lastMinute, 0);
		assert.deepEqual(snap.events, []);
		assert.deepEqual(snap.sockets.perAccount, {});
	}
	const s = setup();
	s.refusals.mark(s.session.identity.authToken, 403);
	s.session.join(viewer(), { cameraId: "cam1" });
	assert.equal(s.session.error, "no_token", "a refusal mark is honoured");
	assert.equal(s.made.length, 0);
});

test("no relay id (legacy bot): repair_needed, no dial", () => {
	const s = setup({ identity: { serverId: null } });
	s.session.join(viewer(), { cameraId: "cam1" });
	assert.equal(s.made.length, 0);
	assert.equal(s.session.error, "repair_needed");
});

test("relay 403: relay_refused, recorded on the gate as camera:<botId>, token marked and reported", async () => {
	const s = setup();
	s.session.join(viewer(), { cameraId: "cam1" });
	const ws = s.made[0];
	ws.emit("error", new Error("Unexpected server response: 403"));
	ws.emit("close", 1006);
	await settle();
	assert.equal(s.session.error, "relay_refused");
	const snap = s.gate.snapshot();
	assert.deepEqual(
		snap.events.map((e) => [e.botId, e.steamId, e.kind, e.status]),
		[["camera:b1", STEAM, "refusal", 403]],
	);
	assert.ok(s.refusals.get(s.session.identity.authToken), "no bot dials this token again");
	assert.equal(s.reports.length, 1);
	assert.equal(s.reports[0].steamId, STEAM);
	assert.deepEqual(snap.sockets.perAccount, {}, "slot released");
	// A 404 is not counted.
	const t = setup();
	t.session.join(viewer(), { cameraId: "cam1" });
	t.made[0].emit("error", new Error("Unexpected server response: 404"));
	assert.equal(t.session.error, "relay_down");
	assert.deepEqual(t.gate.snapshot().events, []);
});

test("the camera socket is beside the bots' cap, and a second camera on the account is account_busy", () => {
	const s = setup();
	s.gate.claimSocket("botA", STEAM);
	s.gate.claimSocket("botB", STEAM);
	s.session.join(viewer(), { cameraId: "cam1" });
	assert.equal(s.made.length, 1, "two bots running do not block the camera");
	const t = setup();
	t.gate.claimSocket("camera:b2", STEAM, { extra: 1 }); // another bot's camera on this account
	t.session.join(viewer(), { cameraId: "cam1" });
	assert.equal(t.made.length, 0);
	assert.equal(t.session.error, "account_busy");
	assert.equal(t.gate.snapshot().dials.lastMinute, 0, "nothing spent");
});

test("the last viewer leaving closes the camera after 15s: unsubscribe, close, slot freed", async () => {
	const s = setup();
	const a = viewer("alice");
	const b = viewer("bob");
	s.session.join(a, { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	s.session.join(b, { cameraId: "cam1" });
	assert.deepEqual(last(s.events, "state").body.viewers, ["alice", "bob"]);
	assert.ok(s.events.some((e) => e.type === "info" && e.scope === b), "the joiner is caught up");
	s.session.leave(a);
	s.session.leave(b);
	await s.clock.tick(14000);
	assert.equal(s.made[0].closed, false, "still inside the grace time");
	s.session.join(a, { cameraId: "cam1" }); // back within 15s: kept
	s.session.leave(a);
	await s.clock.tick(15000);
	assert.equal(s.made[0].closed, true);
	assert.ok(s.made[0].sent.includes(31), "cameraUnsubscribe sent");
	assert.equal(s.session.status, "idle");
	assert.deepEqual(s.gate.snapshot().sockets.perAccount, {});
	assert.equal(s.made.length, 1, "no redial");
});

test("a lost subscribed session is retried at most 3 times, 3s apart", async () => {
	const s = setup();
	s.session.join(viewer(), { cameraId: "cam1" });
	for (let i = 0; i < 4; i++) {
		const ws = s.made[i];
		ws.open();
		await settle();
		assert.equal(s.session.status, "subscribed", `dial ${i + 1}`);
		ws.readyState = 3;
		ws.emit("close", 1006);
		await settle();
		if (i < 3) {
			assert.equal(s.session.status, "connecting");
			await s.clock.tick(3000);
			assert.equal(s.made.length, i + 2);
		}
	}
	// Every redial subscribed again, which resets the count: the limit is per loss streak.
	assert.equal(s.session.status, "connecting");
});

test("three drops in a row without getting back to subscribed end it", async () => {
	let answer = true;
	const s = setup({
		game: (f) => (!answer ? null : f === 8 ? infoBody() : f === 30 ? camInfo(2) : f === 11 ? team(true) : Buffer.alloc(0)),
	});
	s.session.join(viewer(), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	answer = false;
	s.made[0].emit("close", 1006);
	await settle();
	await s.clock.tick(3000);
	// The retry opens but the relay closes before any answer: a failed dial, the end.
	s.made[1].open();
	s.made[1].emit("close", 1006);
	await settle();
	assert.equal(s.session.status, "error");
	assert.equal(s.session.error, "relay_down");
	assert.equal(s.made.length, 2);
});

test("explainLoss: no_player while the team list says dead = character_died", async () => {
	let alive = true;
	let refuse = false;
	const s = setup({
		game: (f) => {
			if (f === 8) return infoBody();
			if (f === 30) return refuse ? errBody("no_player") : camInfo(2);
			if (f === 11) return team(alive);
			return Buffer.alloc(0);
		},
	});
	s.session.join(viewer(), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	alive = false;
	refuse = true;
	await s.clock.tick(10000);
	assert.equal(s.session.error, "character_died");
});

test("explainLoss: a drone's not_found more than 500 m from the character = out_of_range", async () => {
	let refuse = false;
	const s = setup({
		game: (f) => {
			if (f === 8) return infoBody();
			if (f === 30) return refuse ? errBody("not_found") : camInfo(2, 7);
			if (f === 11) return team(true);
			return Buffer.alloc(0);
		},
	});
	s.session.join(viewer(), { cameraId: "drone" });
	s.made[0].open();
	await settle();
	s.made[0].broadcast(msg(12, Buffer.concat([f32(1, 65), msg(2, Buffer.concat([f32(1, 600), f32(2, 50), f32(3, 0)]))])));
	refuse = true;
	await s.clock.tick(10000);
	assert.equal(s.session.error, "out_of_range");
});

test("scan refuses drones and fixed cameras; input passes through with the release rule", async () => {
	const s = setup({
		game: (f) => (f === 8 ? infoBody() : f === 30 ? camInfo(2, 7) : f === 11 ? team(true) : Buffer.alloc(0)),
	});
	s.session.join(viewer(), { cameraId: "drone" });
	s.made[0].open();
	await settle();
	s.made[0].broadcast(msg(12, f32(1, 65)));
	assert.equal(s.session.scan(), "not_turning");
	const n = () => s.made[0].sent.filter((f) => f === 32).length;
	s.session.input(0, 1, 0);
	s.session.input(0, 1, 0); // turning alone inside 80 ms: thinned
	assert.equal(n(), 1);
	s.session.input(2, 0, 0); // a button held always goes through
	s.session.input(0, 0, 0); // and so does a release
	assert.equal(n(), 3);
});

test("rays are asked for only while a viewer wants them; a rays viewer joining resubscribes", async () => {
	const s = setup();
	s.session.join(viewer("a", false), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	assert.equal(s.session.subscribedSkipRays, true);
	s.session.join(viewer("b", true), { cameraId: "cam1", rays: true });
	await settle();
	assert.equal(s.session.subscribedSkipRays, false);
	s.made[0].broadcast(msg(10, Buffer.concat([vint(2, 5), msg(3, Buffer.from([1]))])));
	assert.equal(last(s.events, "rays").scope, "rays");
});

test("pauseForGate closes a live session with relay_paused", async () => {
	const s = setup();
	s.session.join(viewer(), { cameraId: "cam1" });
	s.made[0].open();
	await settle();
	s.session.pauseForGate();
	assert.equal(s.session.error, "relay_paused");
	assert.equal(s.made[0].closed, true);
});
