// The Rust+ camera protocol, read and written by hand (docs/camera.md 4.3).
//
// Why not the library's protobuf: @liamcottle/rustplus.js 2.5.0's .proto knows
// neither the v2 subscribe fields (version 2, skipRays 4) nor AppBroadcast
// field 12 (the camera view), and it declares AppCameraRays.Entity.entityId as
// uint32 while the server now sends a 64-bit obscured id, so protobufjs loses
// alignment ("invalid wire type 6") the moment a player is in view. Measured
// 2026-12-10 against [US East] Facepunch Verified 3; field numbers are in the
// project-rustplus-cameras memory. Ported from the camprobe spike, which ran
// against a live server.
//
// Pure: Buffers in, plain objects out. The server omits zero/default fields
// (proto3 style), so every decoder starts from defaults.

// ---------------- reader ----------------

function rv(b, p) {
	let v = 0n;
	let s = 0n;
	let x;
	do {
		if (p >= b.length) throw new Error("truncated varint");
		x = b[p++];
		v |= BigInt(x & 127) << s;
		s += 7n;
	} while (x & 128);
	return [v, p];
}

// -> [{f, wt, n (BigInt, wt0) | b (Buffer, wt2) | x (number, wt1/5)}]
function fields(b) {
	const out = [];
	let p = 0;
	while (p < b.length) {
		let k;
		[k, p] = rv(b, p);
		const f = Number(k >> 3n);
		const wt = Number(k & 7n);
		if (wt === 0) {
			let v;
			[v, p] = rv(b, p);
			out.push({ f, wt, n: v });
		} else if (wt === 5) {
			if (p + 4 > b.length) throw new Error("truncated fixed32");
			out.push({ f, wt, x: b.readFloatLE(p) });
			p += 4;
		} else if (wt === 1) {
			if (p + 8 > b.length) throw new Error("truncated fixed64");
			out.push({ f, wt, x: b.readDoubleLE(p) });
			p += 8;
		} else if (wt === 2) {
			let l;
			[l, p] = rv(b, p);
			l = Number(l);
			if (p + l > b.length) throw new Error("truncated bytes");
			out.push({ f, wt, b: b.subarray(p, p + l) });
			p += l;
		} else {
			throw new Error("wire type " + wt);
		}
	}
	return out;
}

function vec3(b) {
	const v = [0, 0, 0];
	for (const e of fields(b)) if (e.wt === 5 && e.f >= 1 && e.f <= 3) v[e.f - 1] = e.x;
	return v;
}

// A repeated varint field arrives either packed (one wt2 run) or one wt0 per
// value; both are legal protobuf and the server has been seen sending both.
function ints(e, into, signed = false) {
	const conv = (n) => Number(signed ? BigInt.asIntN(32, n) : n);
	if (e.wt === 0) {
		into.push(conv(e.n));
		return;
	}
	if (e.wt !== 2) return;
	let p = 0;
	while (p < e.b.length) {
		let n;
		[n, p] = rv(e.b, p);
		into.push(conv(n));
	}
}

const i32 = (n) => Number(BigInt.asIntN(32, n));

// ---------------- writer ----------------

function wv(n) {
	n = BigInt.asUintN(64, BigInt(n));
	const o = [];
	do {
		let x = Number(n & 127n);
		n >>= 7n;
		if (n) x |= 128;
		o.push(x);
	} while (n);
	return Buffer.from(o);
}
const tag = (f, wt) => wv((f << 3) | wt);
const msg = (f, body) => Buffer.concat([tag(f, 2), wv(body.length), body]);
const str = (f, s) => msg(f, Buffer.from(String(s), "utf8"));
const vint = (f, n) => Buffer.concat([tag(f, 0), wv(n)]);
function f32(f, x) {
	const b = Buffer.alloc(4);
	b.writeFloatLE(x);
	return Buffer.concat([tag(f, 5), b]);
}
function f64(f, x) {
	const b = Buffer.alloc(8);
	b.writeDoubleLE(x);
	return Buffer.concat([tag(f, 1), b]);
}

// ---------------- requests ----------------

// AppRequest field numbers.
const REQ = {
	seq: 1,
	playerId: 2,
	playerToken: 3,
	getInfo: 8,
	getTeamInfo: 11,
	cameraSubscribe: 30,
	cameraUnsubscribe: 31,
	cameraInput: 32,
};

// The pairing's playerToken is a signed int32 (bot docs hold it as a string
// like "-5"); a negative one goes out as a 10-byte varint, as protobuf int32 does.
function playerTokenValue(token) {
	const n = parseInt(String(token), 10);
	if (!Number.isFinite(n)) throw new Error("playerToken is not a number");
	return BigInt.asUintN(64, BigInt(n));
}

function request(seq, playerId, playerToken, body) {
	return Buffer.concat([
		vint(REQ.seq, seq),
		vint(REQ.playerId, BigInt(String(playerId))),
		vint(REQ.playerToken, playerTokenValue(playerToken)),
		body,
	]);
}

const empty = Buffer.alloc(0);
const getInfo = () => msg(REQ.getInfo, empty);
const getTeamInfo = () => msg(REQ.getTeamInfo, empty);
const cameraUnsubscribe = () => msg(REQ.cameraUnsubscribe, empty);

// AppCameraSubscribe: cameraId 1, version 2 (uint32), skipRays 4 (bool). The
// unversioned subscribe is refused with `update_app` on current servers.
function cameraSubscribe({ cameraId, version = 2, skipRays = false }) {
	const parts = [str(1, cameraId), vint(2, version)];
	if (skipRays) parts.push(vint(4, 1));
	return msg(REQ.cameraSubscribe, Buffer.concat(parts));
}

// AppCameraInput: buttons 1, mouseDelta 2 {x 1, y 2}.
function cameraInput({ buttons = 0, x = 0, y = 0 }) {
	return msg(
		REQ.cameraInput,
		Buffer.concat([vint(1, buttons >>> 0), msg(2, Buffer.concat([f32(1, x), f32(2, y)]))]),
	);
}

// ---------------- responses ----------------

function decodeInfo(b) {
	const info = { name: "", mapSize: 0, levelUrl: "", mapImageUrl: "", changeset: "", branch: "", buildDate: 0 };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 2) info.name = e.b.toString("utf8");
		else if (e.f === 5 && e.wt === 0) info.mapSize = Number(e.n);
		else if (e.f === 17 && e.wt === 2) info.levelUrl = e.b.toString("utf8");
		else if (e.f === 18 && e.wt === 2) info.mapImageUrl = e.b.toString("utf8"); // the same picture getMap returns, as a public file
		else if (e.f === 19 && e.wt === 2) info.changeset = e.b.toString("utf8");
		else if (e.f === 20 && e.wt === 2) info.branch = e.b.toString("utf8");
		else if (e.f === 21 && e.wt === 0) info.buildDate = Number(e.n);
	}
	return info;
}

// AppTeamInfo: leaderSteamId 1, members 2 {steamId 1, name 2, x 3, y 4,
// isOnline 5, spawnTime 6, isAlive 7, deathTime 8}. x/y are MAP coordinates
// (world + size/2).
function decodeTeamInfo(b) {
	const t = { leaderSteamId: "0", members: [] };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 0) t.leaderSteamId = e.n.toString();
		else if (e.f === 2 && e.wt === 2) {
			const m = { steamId: "0", name: "", x: 0, y: 0, online: false, alive: false, deathTime: 0 };
			for (const g of fields(e.b)) {
				if (g.f === 1 && g.wt === 0) m.steamId = g.n.toString();
				else if (g.f === 2 && g.wt === 2) m.name = g.b.toString("utf8");
				else if (g.f === 3 && g.wt === 5) m.x = g.x;
				else if (g.f === 4 && g.wt === 5) m.y = g.x;
				else if (g.f === 5 && g.wt === 0) m.online = g.n === 1n;
				else if (g.f === 7 && g.wt === 0) m.alive = g.n === 1n;
				else if (g.f === 8 && g.wt === 0) m.deathTime = Number(g.n);
			}
			t.members.push(m);
		}
	}
	return t;
}

// AppCameraInfo: width 1, height 2, nearPlane 3, farPlane 4, controlFlags 5,
// version 6. version is absent (= 1) on a server that did not grant v2.
function decodeCameraInfo(b) {
	const info = { width: 0, height: 0, nearPlane: 0, farPlane: 0, controlFlags: 0, version: 1 };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 0) info.width = Number(e.n);
		else if (e.f === 2 && e.wt === 0) info.height = Number(e.n);
		else if (e.f === 3 && e.wt === 5) info.nearPlane = e.x;
		else if (e.f === 4 && e.wt === 5) info.farPlane = e.x;
		else if (e.f === 5 && e.wt === 0) info.controlFlags = Number(e.n);
		else if (e.f === 6 && e.wt === 0) info.version = Number(e.n);
	}
	return info;
}

// AppResponse: seq 1, error 5 {error 1}, info 6, teamInfo 9,
// cameraSubscribeInfo 20.
function decodeResponse(b) {
	const r = { seq: 0, error: null };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 0) r.seq = Number(e.n);
		else if (e.f === 5 && e.wt === 2) {
			const code = fields(e.b).find((x) => x.f === 1 && x.wt === 2);
			r.error = code ? code.b.toString("utf8") : "error";
		} else if (e.f === 6 && e.wt === 2) r.info = decodeInfo(e.b);
		else if (e.f === 9 && e.wt === 2) r.teamInfo = decodeTeamInfo(e.b);
		else if (e.f === 20 && e.wt === 2) r.cameraSubscribeInfo = decodeCameraInfo(e.b);
	}
	return r;
}

// ---------------- broadcasts ----------------

// HeldItem: prefabId 1, flags 2 (2 = on/lit), attachments 3 {prefabId 1,
// position 2, rotation 3, flags 4}, holstered 4.
function decodeHeld(b) {
	const h = { prefab: 0, flags: 0, attachments: [], holstered: false };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 0) h.prefab = Number(e.n);
		else if (e.f === 2 && e.wt === 0) h.flags = i32(e.n);
		else if (e.f === 4 && e.wt === 0) h.holstered = e.n === 1n;
		else if (e.f === 3 && e.wt === 2) {
			const a = { prefab: 0, p: [0, 0, 0], r: [0, 0, 0], flags: 0 };
			for (const g of fields(e.b)) {
				if (g.f === 1 && g.wt === 0) a.prefab = Number(g.n);
				else if (g.f === 2 && g.wt === 2) a.p = vec3(g.b);
				else if (g.f === 3 && g.wt === 2) a.r = vec3(g.b);
				else if (g.f === 4 && g.wt === 0) a.flags = i32(g.n);
			}
			h.attachments.push(a);
		}
	}
	return h;
}

// VisiblePlayer: pose 1, wearing 2 (signed item ids), modelFlags 3, mountPose 4,
// waterLevel 5, bodyParts 6, skinSet 7, lookPitch 8, gesture 9, held 10,
// heldAction 11, heldActionCount 12, carried 13 (repeated), wearingParts 14.
function decodePlayer(b) {
	const pl = {
		pose: 0,
		wearing: [],
		flags: 0,
		modelFlags: 0,
		mountPose: 0,
		waterLevel: 0,
		bodyParts: [],
		skinSet: 0,
		lookPitch: 0,
		gesture: 0,
		held: null,
		heldAction: 0,
		heldActionCount: 0,
		carried: [],
		wearingParts: [],
	};
	for (const h of fields(b)) {
		switch (h.f) {
			case 1: if (h.wt === 0) pl.pose = Number(h.n); break;
			case 2: ints(h, pl.wearing, true); break;
			case 3: if (h.wt === 0) pl.flags = pl.modelFlags = i32(h.n); break;
			case 4: if (h.wt === 0) pl.mountPose = i32(h.n); break;
			case 5: if (h.wt === 5) pl.waterLevel = h.x; break;
			case 6: ints(h, pl.bodyParts); break;
			case 7: if (h.wt === 0) pl.skinSet = Number(h.n); break;
			case 8: if (h.wt === 5) pl.lookPitch = h.x; break;
			case 9: if (h.wt === 0) pl.gesture = Number(h.n); break;
			case 10: if (h.wt === 2) pl.held = decodeHeld(h.b); break;
			case 11: if (h.wt === 0) pl.heldAction = i32(h.n); break;
			case 12: if (h.wt === 0) pl.heldActionCount = Number(h.n); break;
			case 13: if (h.wt === 2) pl.carried.push(decodeHeld(h.b)); break;
			case 14: ints(h, pl.wearingParts); break;
		}
	}
	return pl;
}

/**
 * VisibleEntity, flat, in the contract's shape (docs/camera.md 4.2): always
 * {id, prefab, p, r (degrees), scale, flags, grade, skin, ms, variant, health};
 * name, pivots, values, lastEvent, eventCount, model, player, pl only when the
 * server sent them. id/skin/ms are strings: they are 64-bit.
 */
function decodeEntity(b) {
	const en = {
		id: "0",
		prefab: 0,
		p: [0, 0, 0],
		r: [0, 0, 0],
		scale: 1,
		flags: 0,
		grade: 0,
		skin: "0",
		ms: "0",
		variant: 0,
		health: 1,
	};
	const pivots = [];
	const values = [];
	for (const g of fields(b)) {
		switch (g.f) {
			case 1: if (g.wt === 0) en.id = g.n.toString(); break;
			case 2: if (g.wt === 0) en.prefab = Number(g.n); break;
			case 3: if (g.wt === 2) en.p = vec3(g.b); break;
			case 4: if (g.wt === 2) en.r = vec3(g.b); break;
			case 5: if (g.wt === 5) en.scale = g.x; break;
			case 6: if (g.wt === 0) en.flags = i32(g.n); break;
			case 7: if (g.wt === 0) en.grade = Number(g.n); break;
			case 8: if (g.wt === 0) en.skin = g.n.toString(); break;
			case 9: if (g.wt === 0) en.ms = g.n.toString(); break;
			case 11: if (g.wt === 2) en.name = g.b.toString("utf8"); break;
			case 12:
				if (g.wt === 2) {
					en.player = true;
					en.pl = decodePlayer(g.b);
				}
				break;
			case 17: if (g.wt === 0) en.model = Number(g.n); break;
			case 20: if (g.wt === 5) en.health = g.x; break;
			case 21: if (g.wt === 0) en.variant = Number(g.n); break;
			// One rotation (quaternion x,y,z,w) per turning joint: turret yaw, pitch...
			case 29:
				if (g.wt === 2) {
					const q = [0, 0, 0, 0];
					for (const h of fields(g.b)) if (h.wt === 5 && h.f >= 1 && h.f <= 4) q[h.f - 1] = h.x;
					pivots.push(q);
				}
				break;
			// Floats that drive animator parameters; packed or not.
			case 30:
				if (g.wt === 5) values.push(g.x);
				else if (g.wt === 2) for (let o = 0; o + 4 <= g.b.length; o += 4) values.push(g.b.readFloatLE(o));
				break;
			case 31: if (g.wt === 0) en.lastEvent = i32(g.n); break;
			case 32: if (g.wt === 0) en.eventCount = Number(g.n); break;
		}
	}
	if (pivots.length) en.pivots = pivots;
	if (values.length) en.values = values;
	return en;
}

/**
 * AppCameraView: fov 1, position 2, rotation 3 (radians), time of day 4
 * (hours), entities 5, removed ids 6, allEntities 7, server time 8 (double,
 * seconds). `hour` is the hour of day; `time` is field 8, the clock the browser
 * times movement between updates with (the names the web engine reads).
 */
function decodeView(b) {
	const v = { fov: 65, pos: [0, 0, 0], rot: [0, 0, 0], hour: 12, time: 0, all: false, ents: [], removed: [] };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 5) v.fov = e.x;
		else if (e.f === 2 && e.wt === 2) v.pos = vec3(e.b);
		else if (e.f === 3 && e.wt === 2) v.rot = vec3(e.b);
		else if (e.f === 4 && e.wt === 5) v.hour = e.x;
		else if (e.f === 5 && e.wt === 2) v.ents.push(decodeEntity(e.b));
		else if (e.f === 6) {
			const ids = [];
			if (e.wt === 0) ids.push(e.n);
			else if (e.wt === 2) {
				let p = 0;
				while (p < e.b.length) {
					let n;
					[n, p] = rv(e.b, p);
					ids.push(n);
				}
			}
			for (const n of ids) v.removed.push(n.toString());
		} else if (e.f === 7 && e.wt === 0) v.all = e.n === 1n;
		else if (e.f === 8 && (e.wt === 1 || e.wt === 5)) v.time = e.x;
	}
	return v;
}

// AppTreeCells: cellSize 1 (f32, 100), gridSize 2 (45 on a 4500 map), radius 3
// (f32, 500), cells 4 {index 1, version 2, prefabIds 3, trees 5 (9 bytes per
// tree)}, generation 5, dropped 6.
function decodeTrees(b) {
	const t = { cellSize: 0, gridSize: 0, radius: 0, generation: 0, cells: [], dropped: [] };
	for (const e of fields(b)) {
		if (e.f === 1 && e.wt === 5) t.cellSize = e.x;
		else if (e.f === 2 && e.wt === 0) t.gridSize = Number(e.n);
		else if (e.f === 3 && e.wt === 5) t.radius = e.x;
		else if (e.f === 5 && e.wt === 0) t.generation = Number(e.n);
		else if (e.f === 6) ints(e, t.dropped);
		else if (e.f === 4 && e.wt === 2) {
			const c = { index: 0, version: 0, prefabIds: [], trees: "" };
			for (const g of fields(e.b)) {
				if (g.f === 1 && g.wt === 0) c.index = Number(g.n);
				else if (g.f === 2 && g.wt === 0) c.version = Number(g.n);
				else if (g.f === 3) ints(g, c.prefabIds);
				else if (g.f === 5 && g.wt === 2) c.trees = Buffer.from(g.b).toString("base64");
			}
			t.cells.push(c);
		}
	}
	return t;
}

// AppCameraRays as the viewer needs it: sample offset 2, ray data 3, samples
// per render 10 (3000 default). The data is passed on undecoded (base64).
function decodeRays(b) {
	let o = 0;
	let n = 3000;
	let data = null;
	for (const g of fields(b)) {
		if (g.f === 2 && g.wt === 0) o = Number(g.n);
		else if (g.f === 3 && g.wt === 2) data = g.b;
		else if (g.f === 10 && g.wt === 0) n = Number(g.n);
	}
	return data ? { n, o, d: Buffer.from(data).toString("base64") } : null;
}

// AppBroadcast: cameraRays 10, treeCells 11, cameraView 12.
function decodeBroadcast(b) {
	const out = {};
	for (const e of fields(b)) {
		if (e.wt !== 2) continue;
		if (e.f === 10) {
			const r = decodeRays(e.b);
			if (r) out.rays = r;
		} else if (e.f === 11) out.trees = decodeTrees(e.b);
		else if (e.f === 12) out.view = decodeView(e.b);
	}
	return out;
}

// AppMessage: response 1, broadcast 2.
function decodeMessage(buf) {
	const out = {};
	for (const e of fields(Buffer.from(buf))) {
		if (e.wt !== 2) continue;
		if (e.f === 1) out.response = decodeResponse(e.b);
		else if (e.f === 2) out.broadcast = decodeBroadcast(e.b);
	}
	return out;
}

module.exports = {
	// reader
	rv,
	fields,
	vec3,
	// writer (exported for tests and the dev server)
	wv,
	tag,
	msg,
	str,
	vint,
	f32,
	f64,
	// requests
	REQ,
	request,
	getInfo,
	getTeamInfo,
	cameraSubscribe,
	cameraUnsubscribe,
	cameraInput,
	// decoding
	decodeMessage,
	decodeResponse,
	decodeBroadcast,
	decodeInfo,
	decodeTeamInfo,
	decodeCameraInfo,
	decodeView,
	decodeEntity,
	decodePlayer,
	decodeHeld,
	decodeTrees,
	decodeRays,
};
