// The relay route at the wire, against LOCAL servers only (never Facepunch):
//
//   1. patch-proto.js applied to a scratch copy of rustplus.js teaches the
//      library `addressOverride` and `wsProtocols`, and is idempotent;
//   2. the patched library then dials the override URL with exactly the
//      measured subprotocols ["rustplus.auth.v1", base64url(token)];
//   3. a refused upgrade surfaces as "Unexpected server response: 403", which
//      classifyRelayFailure files as relink_needed;
//   4. a direct port that resets the upgrade surfaces as a hang-up, the
//      signature of a server on the 2026-11-06 relay-only hotfix.
//
// The scratch copy lives under node_modules/ (gitignored) so the copied
// library still resolves ws/protobufjs/jimp from node-bot's own node_modules.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const net = require("net");
const { execFileSync } = require("child_process");
const { WebSocketServer } = require("ws");
const {
	authSubprotocols,
	classifyRelayFailure,
	classifyDirectFailure,
} = require("./relayRoute.js");

const ROOT = path.resolve(__dirname, "..");
const LIB_SRC = path.join(ROOT, "node_modules", "@liamcottle", "rustplus.js");
const SCRATCH = path.join(ROOT, "node_modules", `.relay-wire-test-${process.pid}`);
const LIB_DST = path.join(SCRATCH, "node_modules", "@liamcottle", "rustplus.js");

const STEAM = "76561198000000001";
const TOKEN = `${Buffer.from(JSON.stringify({ steamId: STEAM, iss: 1, exp: 4102444800 })).toString("base64url")}.sig`;

let RustPlus;
let patchOutput = [];

test.before(() => {
	fs.rmSync(SCRATCH, { recursive: true, force: true });
	fs.mkdirSync(LIB_DST, { recursive: true });
	fs.copyFileSync(path.join(ROOT, "patch-proto.js"), path.join(SCRATCH, "patch-proto.js"));
	for (const f of ["rustplus.js", "rustplus.proto", "camera.js"]) {
		fs.copyFileSync(path.join(LIB_SRC, f), path.join(LIB_DST, f));
	}
	for (let i = 0; i < 2; i++) {
		patchOutput.push(
			execFileSync(process.execPath, [path.join(SCRATCH, "patch-proto.js")], {
				cwd: SCRATCH,
				encoding: "utf8",
			}),
		);
	}
	RustPlus = require(path.join(LIB_DST, "rustplus.js"));
});

test.after(() => {
	fs.rmSync(SCRATCH, { recursive: true, force: true });
});

test("patch-proto: the library learns addressOverride + wsProtocols, idempotently", () => {
	const lib = fs.readFileSync(path.join(LIB_DST, "rustplus.js"), "utf8");
	assert.ok(lib.includes("var address = this.addressOverride || ("));
	assert.ok(
		lib.includes(
			"if (this.cancelled) return; this.websocket = new WebSocket(address, this.wsProtocols, this.wsOptions || {})",
		),
	);
	assert.equal(lib.split("if (this.cancelled) return;").length, 2, "guard inserted exactly once");
	assert.match(patchOutput[1], /ws-options\/protocols\/cancel patch already applied/);
	assert.match(patchOutput[1], /relay address patch already applied/);
});

function listen(server) {
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function dial(rp) {
	return new Promise((resolve) => {
		rp.on("connected", () => resolve({ connected: true }));
		rp.on("error", (err) => resolve({ error: err }));
		rp.connect();
	});
}

test("relay dial: override URL + the measured subprotocols; 403 -> relink_needed", async () => {
	const seen = [];
	const http = require("http").createServer();
	const wss = new WebSocketServer({
		server: http,
		verifyClient: (info, cb) => {
			seen.push({
				url: info.req.url,
				protocols: info.req.headers["sec-websocket-protocol"],
			});
			if (info.req.url === "/socket/bad") return cb(false, 403);
			cb(true);
		},
		handleProtocols: (protocols) => (protocols.has("rustplus.auth.v1") ? "rustplus.auth.v1" : false),
	});
	const port = await listen(http);
	try {
		const good = new RustPlus(null, null, STEAM, "-5");
		good.addressOverride = `ws://127.0.0.1:${port}/socket/good`;
		good.wsProtocols = authSubprotocols(TOKEN);
		const ok = await dial(good);
		assert.equal(ok.connected, true, ok.error && ok.error.message);
		good.disconnect();
		assert.equal(seen[0].url, "/socket/good");
		assert.deepEqual(seen[0].protocols.split(/\s*,\s*/), [
			"rustplus.auth.v1",
			Buffer.from(TOKEN).toString("base64url"),
		]);

		const bad = new RustPlus(null, null, STEAM, "-5");
		bad.addressOverride = `ws://127.0.0.1:${port}/socket/bad`;
		bad.wsProtocols = authSubprotocols(TOKEN);
		bad.on("disconnected", () => {});
		const refused = await dial(bad);
		assert.ok(refused.error, "a refused upgrade is an 'error' event");
		assert.match(refused.error.message, /Unexpected server response: 403/);
		const f = classifyRelayFailure(refused.error);
		assert.equal(f.state, "relink_needed");
		assert.equal(f.gate, "refusal");
		bad.disconnect();
	} finally {
		wss.close();
		http.close();
	}
});

test("direct dial to a port that resets the upgrade reads as a hang-up", async () => {
	const sockets = new Set();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		// What a server on the relay-only hotfix does: hold the TCP connection,
		// then drop it the moment the HTTP upgrade request arrives.
		socket.once("data", () => socket.destroy());
	});
	const port = await listen(server);
	try {
		const rp = new RustPlus("127.0.0.1", port, STEAM, "-5");
		rp.on("disconnected", () => {});
		const res = await dial(rp);
		assert.ok(res.error);
		assert.equal(classifyDirectFailure(res.error).kind, "hangup", res.error.message);
		rp.disconnect();
	} finally {
		for (const s of sockets) s.destroy();
		server.close();
	}
});

// --- review #7: a torn-down instance never opens a socket ---
//
// rustplus.js builds the websocket inside protobuf.load().then(). A teardown in
// that window (cleanupRustplusInstance, e.g. the relay gate tripping right
// after a dial) used to find no socket to close; the promise then opened one
// on the detached instance. The patch makes a cancelled instance return first.

test("#7 a cancelled instance never opens a socket (the real patched library)", async () => {
	let upgrades = 0;
	const http = require("http").createServer();
	const wss = new WebSocketServer({
		server: http,
		verifyClient: (info, cb) => {
			upgrades += 1;
			cb(true);
		},
		handleProtocols: () => "rustplus.auth.v1",
	});
	const port = await listen(http);
	try {
		// Control: the same dial without cancel does reach the server.
		const control = new RustPlus(null, null, STEAM, "-5");
		control.addressOverride = `ws://127.0.0.1:${port}/socket/x`;
		control.wsProtocols = authSubprotocols(TOKEN);
		assert.equal((await dial(control)).connected, true);
		control.disconnect();
		assert.equal(upgrades, 1);

		// Cancelled before protobuf.load resolves, exactly what teardown does.
		const rp = new RustPlus(null, null, STEAM, "-5");
		rp.addressOverride = `ws://127.0.0.1:${port}/socket/x`;
		rp.wsProtocols = authSubprotocols(TOKEN);
		let events = 0;
		rp.on("connected", () => events++);
		rp.on("error", () => events++);
		rp.connect();
		rp.cancelled = true;
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(rp.websocket, undefined, "no socket was built");
		assert.equal(upgrades, 1, "the server never saw a second upgrade");
		assert.equal(events, 0);
	} finally {
		wss.close();
		http.close();
	}
});

test("#7 the bot's own teardown cancels an instance still inside connect()", async () => {
	let upgrades = 0;
	const http = require("http").createServer();
	const wss = new WebSocketServer({
		server: http,
		verifyClient: (info, cb) => {
			upgrades += 1;
			cb(true);
		},
		handleProtocols: () => "rustplus.auth.v1",
	});
	const port = await listen(http);
	try {
		const RustPlusBot = require("./RustPlusBot.js");
		const bot = Object.create(RustPlusBot.prototype);
		bot.log = { info() {}, warn() {}, error() {}, debug() {} };
		const rp = new RustPlus(null, null, STEAM, "-5");
		rp.addressOverride = `ws://127.0.0.1:${port}/socket/x`;
		rp.wsProtocols = authSubprotocols(TOKEN);
		bot.rustplus = rp;
		rp.connect();
		bot.cleanupRustplusInstance(); // before the proto has loaded
		await new Promise((r) => setTimeout(r, 400));
		assert.equal(rp.cancelled, true);
		assert.ok(!rp.websocket, "no socket on the detached instance");
		assert.equal(upgrades, 0);
	} finally {
		wss.close();
		http.close();
	}
});
