// Offline camera server for building the web page without a game server.
//
//   node camera/dev/devServer.js --session <session.json> [--port 2299]
//        [--host 127.0.0.1] [--assets <cache dir>] [--map <file.map>]
//
// It NEVER dials Facepunch's relay. It runs the real cameraHub and an
// in-memory cameraStore over the real websocket protocol (docs/camera.md
// 4.2), pre-filled from a camprobe session.json (entities into cells, tree
// cells, the world), and swaps the live session for a simulated one:
// `connect` with cameraId "practice" flies the camprobe spike's practice drone
// (controlFlags 7, version 2, a pose 20 times a second, obeying `input`, a
// pretend character at the start, cut at 600 m); any other id answers
// not_found. The ticket is the fixed string "dev", any number of times.
//
// Also, with permissive CORS:
//   GET /dev/map[/<name>]  the --map file (world.levelUrl points here)
//   GET /dev/a/<path>      a disk-caching proxy for files.facepunch.com/rustplus/
//
// Defaults: --assets <session dir>/../assets/cache, --map the first .map in
// <session dir>/../world (the camprobe layout).

const fs = require("fs");
const path = require("path");
const http = require("http");
const { CameraHub, refuseUpgrade } = require("../cameraHub.js");
const { CameraStore, makeMemoryFiles } = require("../cameraStore.js");

const ASSET_BASE = "https://files.facepunch.com/rustplus/";
const TYPES = {
	".json": "application/json",
	".glb": "model/gltf-binary",
	".ktx2": "image/ktx2",
	".clips": "application/octet-stream",
	".bin": "application/octet-stream",
	".js": "text/javascript",
};

function args(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
	}
	return out;
}

// ---------------- the practice drone ----------------

// Flies like Rust's Drone.UserInput, but nothing is sent to any game:
// forward/back/left/right, sprint = up, duck = down, mouse x = turn, mouse y =
// camera tilt (-5 degrees per unit, clamped +-60). Ported from camprobe.
class SimSession {
	constructor({ botId, emit, world, start, log }) {
		this.botId = botId;
		this.emit = emit;
		this.world = world;
		this.start0 = start;
		this.log = log;
		this.identity = {};
		this.status = "idle";
		this.error = null;
		this.cameraId = null;
		this.wantCamera = null;
		this.info = null;
		this.viewers = new Set();
		this.lines = [];
		this.sim = null;
		this.idleTimer = null;
	}

	_line(text) {
		this.lines.push(`${new Date().toISOString().slice(11, 19)} ${text}`);
		this.lines = this.lines.slice(-20);
		this.log(text);
	}

	isLive() {
		return !!this.sim || !!this.idleTimer;
	}

	stateBody() {
		const s = {
			status: this.status,
			controlFlags: this.info ? this.info.controlFlags : 0,
			version: this.info ? this.info.version : 0,
			viewers: [...this.viewers].map((v) => v.user),
			log: this.lines.slice(),
		};
		if (this.error) s.error = this.error;
		if (this.cameraId) s.cameraId = this.cameraId;
		return s;
	}

	emitState() {
		this.emit("state", this.stateBody(), "all");
	}

	join(viewer, { cameraId }) {
		this.viewers.add(viewer);
		clearTimeout(this.idleTimer);
		this.idleTimer = null;
		if (this.sim && cameraId === this.cameraId) {
			this.emit("world", this.world, viewer);
			this.emit("info", this.info, viewer);
			this.emit("body", this.body, viewer);
			this.emitState();
			return;
		}
		this._stop();
		this.cameraId = cameraId;
		this.error = null;
		if (cameraId !== "practice") {
			this._line(`subscribing to ${JSON.stringify(cameraId)}`);
			this._line("the game answered not_found (the dev server only has \"practice\")");
			this.status = "error";
			this.error = "not_found";
			this.viewers.clear();
			this.emitState();
			return;
		}
		this.status = "subscribed";
		this.info = { width: 320, height: 180, nearPlane: 0, farPlane: 250, controlFlags: 7, version: 2 };
		const p = this.start0.pos;
		this.sim = {
			pos: [...p],
			yaw: this.start0.rot[1],
			pitch: 15,
			vel: [0, 0, 0],
			buttons: 0,
			turn: 0,
			last: Date.now(),
			inputAt: 0,
			hour: this.start0.hour,
		};
		this.body = { x: p[0], y: null, z: p[2], alive: true, online: false };
		this.emit("world", this.world, "joined");
		this.emit("info", this.info, "joined");
		this.emit("body", this.body, "joined");
		this._line("practice drone started (simulated: no game server is contacted)");
		this.sim.timer = setInterval(() => this._tick(), 50);
		this.emitState();
	}

	leave(viewer) {
		if (!this.viewers.delete(viewer)) return;
		if (!this.viewers.size && this.sim) {
			this.idleTimer = setTimeout(() => {
				this.idleTimer = null;
				this._line("nobody watching for 15s - closing the camera");
				this.close();
			}, 15000);
		}
		this.emitState();
	}

	_tick() {
		const sim = this.sim;
		const now = Date.now();
		const dt = Math.min(0.2, (now - sim.last) / 1000);
		sim.last = now;
		// The game lets go of held inputs after 1.5s of silence.
		if (now - sim.inputAt > 1500) {
			sim.buttons = 0;
			sim.turn = 0;
		}
		const b = sim.buttons;
		const f = (b & 2 ? 1 : 0) - (b & 4 ? 1 : 0);
		const r = (b & 16 ? 1 : 0) - (b & 8 ? 1 : 0);
		const up = (b & 128 ? 1 : 0) - (b & 64 ? 1 : 0);
		const sn = Math.sin(sim.yaw);
		const cs = Math.cos(sim.yaw);
		const len = Math.hypot(f, r) || 1;
		const drag = Math.exp(-1.3 * dt);
		sim.vel[0] = sim.vel[0] * drag + ((sn * f + cs * r) / len) * 10 * dt;
		sim.vel[2] = sim.vel[2] * drag + ((cs * f - sn * r) / len) * 10 * dt;
		sim.vel[1] = sim.vel[1] * drag + up * 10 * dt;
		for (let i = 0; i < 3; i++) sim.pos[i] += sim.vel[i] * dt;
		// No terrain here: sea level is the floor.
		if (sim.pos[1] < 0.3) {
			sim.pos[1] = 0.3;
			sim.vel[1] = Math.max(0, sim.vel[1]);
		}
		sim.yaw += sim.turn * 1.2 * dt;
		if (Math.hypot(sim.pos[0] - this.body.x, sim.pos[2] - this.body.z) > 600) {
			this._line("practice drone: 600 m from the character, where the real one was cut off");
			this._stop();
			this.status = "error";
			this.error = "out_of_range";
			this.viewers.clear();
			this.emitState();
			return;
		}
		this.emit(
			"view",
			{
				fov: 65,
				pos: sim.pos.slice(),
				rot: [(sim.pitch * Math.PI) / 180, sim.yaw, 0],
				hour: sim.hour,
				time: now / 1000,
				all: false,
				ents: [],
				removed: [],
			},
			"joined",
		);
	}

	input(buttons, dx, dy) {
		const sim = this.sim;
		if (!sim) return;
		sim.buttons = buttons;
		sim.turn = dx * 0.3125;
		sim.pitch = Math.max(-60, Math.min(60, sim.pitch + dy * -5));
		sim.inputAt = Date.now();
		if (buttons & 1024) this._line("practice drone: cargo drop pressed");
	}

	scan() {
		return this.sim ? "not_turning" : "not_subscribed";
	}

	_stop() {
		if (this.sim) clearInterval(this.sim.timer);
		this.sim = null;
	}

	close() {
		clearTimeout(this.idleTimer);
		this.idleTimer = null;
		if (this.sim) this._line("practice drone stopped");
		this._stop();
		if (this.status !== "error") this.status = "idle";
		this.viewers.clear();
		this.emitState();
	}

	pauseForGate() {
		this.close();
	}
}

// ---------------- assets ----------------

function makeAssetProxy(cacheDir) {
	const inflight = new Map();
	return async function asset(rel) {
		if (!/^[A-Za-z0-9._/-]+$/.test(rel) || rel.includes("..")) throw Object.assign(new Error("bad asset path"), { status: 400 });
		const file = path.join(cacheDir, rel);
		if (fs.existsSync(file)) return fs.promises.readFile(file);
		let p = inflight.get(rel);
		if (!p) {
			p = (async () => {
				const r = await fetch(ASSET_BASE + rel);
				if (!r.ok) throw Object.assign(new Error(`${rel}: HTTP ${r.status}`), { status: r.status === 404 ? 404 : 502 });
				const buf = Buffer.from(await r.arrayBuffer());
				await fs.promises.mkdir(path.dirname(file), { recursive: true });
				await fs.promises.writeFile(file, buf);
				return buf;
			})();
			inflight.set(rel, p);
			p.finally(() => inflight.delete(rel)).catch(() => {});
		}
		return p;
	};
}

// ---------------- main ----------------

async function main() {
	const a = args(process.argv.slice(2));
	if (!a.session || a.session === true) {
		console.error("usage: node camera/dev/devServer.js --session <session.json> [--port 2299] [--host 127.0.0.1] [--assets dir] [--map file]");
		process.exit(2);
	}
	const sessionFile = path.resolve(a.session);
	const base = path.dirname(sessionFile);
	const port = Number(a.port) || 2299;
	const host = typeof a.host === "string" ? a.host : "127.0.0.1";
	const assetsDir = path.resolve(typeof a.assets === "string" ? a.assets : path.join(base, "..", "assets", "cache"));
	let mapFile = typeof a.map === "string" ? path.resolve(a.map) : null;
	if (!mapFile) {
		const worldDir = path.join(base, "..", "world");
		const found = fs.existsSync(worldDir) ? fs.readdirSync(worldDir).find((f) => f.endsWith(".map")) : null;
		mapFile = found ? path.join(worldDir, found) : null;
	}
	const snap = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
	const server0 = snap.server || {};
	const size = server0.mapSize || (snap.world && snap.world.size) || 4500;
	const mapName = mapFile ? path.basename(mapFile) : "none.map";
	const origin = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
	const world = {
		levelUrl: `${origin}/dev/map/${encodeURIComponent(mapName)}`,
		size,
		buildDate: server0.buildDate || 0,
		branch: server0.branch || "release",
		wipe: mapName,
	};

	const botId = "dev";
	const store = new CameraStore({ files: makeMemoryFiles() });
	await store.setWorld(botId, world);
	await store.addView(botId, snap.ents || []);
	if (snap.treeMeta && snap.trees) await store.addTrees(botId, snap.treeMeta, snap.trees);
	if (snap.camera && snap.pose) {
		const flags = /drone/i.test(snap.camera) ? 7 : 2;
		await store.noteCamera(botId, { id: snap.camera, pos: snap.pose.pos, controlFlags: flags });
	}
	await store.flush();
	const index = await store.index(botId);

	const start = {
		pos: (snap.pose && snap.pose.pos) || [0, 10, 0],
		rot: (snap.pose && snap.pose.rot) || [0, 0, 0],
		hour: (snap.pose && snap.pose.hour) || 12,
	};
	const say = (m) => console.log(`${new Date().toISOString()} [camera:dev] ${m}`);
	const hub = new CameraHub({
		store,
		relay: {},
		redeem: (t) => (t === "dev" ? { botId, user: "dev", identity: {} } : null),
		createSession: (id, identity, emit) => new SimSession({ botId: id, emit, world, start, log: say }),
		log: {
			info: say,
			warn: say,
			error: say,
			debug() {},
			child() {
				return this;
			},
		},
	});
	const asset = makeAssetProxy(assetsDir);

	const cors = {
		"access-control-allow-origin": "*",
		"access-control-allow-methods": "GET, OPTIONS",
		"access-control-allow-headers": "*",
	};
	const server = http.createServer(async (req, res) => {
		const u = new URL(req.url, origin);
		if (req.method === "OPTIONS") {
			res.writeHead(204, cors);
			return res.end();
		}
		try {
			if (u.pathname === "/dev/map" || u.pathname.startsWith("/dev/map/")) {
				if (!mapFile || !fs.existsSync(mapFile)) {
					res.writeHead(404, cors);
					return res.end("no map file (--map)");
				}
				const stat = fs.statSync(mapFile);
				res.writeHead(200, {
					...cors,
					"content-type": "application/octet-stream",
					"content-length": stat.size,
					"cache-control": "public, max-age=31536000, immutable",
				});
				return fs.createReadStream(mapFile).pipe(res);
			}
			if (u.pathname.startsWith("/dev/a/")) {
				const rel = decodeURIComponent(u.pathname.slice("/dev/a/".length));
				const buf = await asset(rel);
				res.writeHead(200, {
					...cors,
					"content-type": TYPES[path.extname(rel)] || "application/octet-stream",
					"content-length": buf.length,
					"cache-control": rel.endsWith("release.json") || rel.endsWith("staging.json") ? "no-cache" : "public, max-age=31536000, immutable",
				});
				return res.end(buf);
			}
			if (u.pathname === "/camera/stats") {
				res.writeHead(200, { ...cors, "content-type": "application/json" });
				return res.end(JSON.stringify(hub.stats()));
			}
			res.writeHead(404, cors);
			res.end();
		} catch (err) {
			res.writeHead(err.status || 500, cors);
			res.end(String(err.message));
		}
	});
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => {});
		const pathname = new URL(req.url, origin).pathname;
		if (pathname === "/camera/stream") return hub.handleUpgrade(req, socket, head);
		refuseUpgrade(socket, 404, { error: "not found" });
	});
	server.listen(port, host, () => {
		const ws = origin.replace(/^http/, "ws");
		console.log("camera dev server (offline: never contacts companion-rust.facepunch.com)");
		console.log(`  stream  ${ws}/camera/stream?ticket=dev`);
		console.log(`  map     ${world.levelUrl}${mapFile ? "" : "   (no --map file: 404)"}`);
		console.log(`  assets  ${origin}/dev/a/<path>   (cache ${assetsDir})`);
		console.log(`  stats   ${origin}/camera/stats`);
		console.log(
			`  store   ${Object.keys(index.cells).length} cells, ${index.cameras.length} camera(s), ` +
				`world ${size} m, from ${sessionFile}`,
		);
		console.log('  connect with cameraId "practice" to fly the simulated drone; any other id answers not_found');
	});
	const stop = () => {
		hub.shutdown();
		server.close();
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}

if (require.main === module) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}

module.exports = { SimSession };
