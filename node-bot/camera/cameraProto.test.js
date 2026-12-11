// The hand-written camera protobuf (cameraProto.js) against hand-built bytes:
// the field numbers measured on a live server 2026-12-10/11 (the
// project-rustplus-cameras memory). The server omits zero fields and sends
// repeated varints both packed and unpacked, so both are pinned here.

const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("./cameraProto.js");
const { msg, str, vint, f32, f64, wv, tag, fields } = P;

const vec = (f, [x, y, z]) => msg(f, Buffer.concat([f32(1, x), f32(2, y), f32(3, z)]));
const packed = (f, nums) => msg(f, Buffer.concat(nums.map((n) => wv(n))));
const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-3, `${a} != ${b}`);

test("request: seq, playerId, a NEGATIVE playerToken as a 10-byte varint, then the body", () => {
	const buf = P.request(7, "76561198000000001", "-5", P.getInfo());
	const f = fields(buf);
	assert.equal(f[0].f, 1);
	assert.equal(f[0].n, 7n);
	assert.equal(f[1].n, 76561198000000001n, "SteamID64 survives (no Number rounding)");
	assert.equal(BigInt.asIntN(64, f[2].n), -5n);
	assert.equal(f[3].f, 8, "getInfo is AppRequest field 8");
	assert.equal(f[3].b.length, 0);
});

test("cameraSubscribe: cameraId 1, version 2, skipRays 4 only when set", () => {
	const inner = (buf) => fields(fields(buf)[0].b);
	let f = inner(P.cameraSubscribe({ cameraId: "drone4", version: 2, skipRays: true }));
	assert.equal(fields(P.cameraSubscribe({ cameraId: "x" }))[0].f, 30);
	assert.equal(f[0].b.toString(), "drone4");
	assert.deepEqual([f[1].f, f[1].n], [2, 2n]);
	assert.deepEqual([f[2].f, f[2].n], [4, 1n]);
	f = inner(P.cameraSubscribe({ cameraId: "drone4", version: 2, skipRays: false }));
	assert.equal(f.length, 2, "skipRays false is omitted, like the server does");
});

test("cameraInput: buttons 1, mouseDelta 2 {x, y}; unsubscribe/teamInfo are empty messages", () => {
	const top = fields(P.cameraInput({ buttons: 1024, x: 1.5, y: -2 }));
	assert.equal(top[0].f, 32);
	const f = fields(top[0].b);
	assert.equal(f[0].n, 1024n);
	const d = fields(f[1].b);
	approx(d[0].x, 1.5);
	approx(d[1].x, -2);
	assert.deepEqual([...P.cameraUnsubscribe()], [...msg(31, Buffer.alloc(0))]);
	assert.deepEqual([...P.getTeamInfo()], [...msg(11, Buffer.alloc(0))]);
});

test("response: error, getInfo (levelUrl, size, build) and cameraSubscribeInfo", () => {
	const info = msg(
		6,
		Buffer.concat([
			str(1, "[US East] Test"),
			vint(5, 4500),
			str(17, "https://files.facepunch.com/rust/maps/x/proceduralmap.4500.1.map"),
			str(18, "https://files.facepunch.com/rust/maps/x/map.jpg"),
			str(19, "131693-fea648"),
			str(20, "release"),
			vint(21, 1796754260),
		]),
	);
	const r = P.decodeMessage(msg(1, Buffer.concat([vint(1, 3), info])));
	assert.equal(r.response.seq, 3);
	assert.equal(r.response.error, null);
	assert.deepEqual(r.response.info, {
		name: "[US East] Test",
		mapSize: 4500,
		levelUrl: "https://files.facepunch.com/rust/maps/x/proceduralmap.4500.1.map",
		mapImageUrl: "https://files.facepunch.com/rust/maps/x/map.jpg",
		changeset: "131693-fea648",
		branch: "release",
		buildDate: 1796754260,
	});
	const err = P.decodeMessage(msg(1, Buffer.concat([vint(1, 4), msg(5, str(1, "player_online"))])));
	assert.equal(err.response.error, "player_online");
	// nearPlane 0 is omitted on the wire (proto2 `required` broke on exactly this).
	const cam = msg(20, Buffer.concat([vint(1, 320), vint(2, 180), f32(4, 250), vint(5, 7), vint(6, 2)]));
	const c = P.decodeMessage(msg(1, Buffer.concat([vint(1, 5), cam]))).response.cameraSubscribeInfo;
	assert.deepEqual(c, { width: 320, height: 180, nearPlane: 0, farPlane: 250, controlFlags: 7, version: 2 });
	const v1 = P.decodeMessage(msg(1, Buffer.concat([vint(1, 6), msg(20, vint(1, 320))]))).response;
	assert.equal(v1.cameraSubscribeInfo.version, 1, "no version field = v1 (no Premium)");
});

test("teamInfo: members with map coords, online/alive", () => {
	const m = msg(
		2,
		Buffer.concat([vint(1, 76561198000000001n), str(2, "Nils"), f32(3, 100), f32(4, 4000), vint(7, 1)]),
	);
	const r = P.decodeMessage(msg(1, Buffer.concat([vint(1, 9), msg(9, Buffer.concat([vint(1, 1), m]))])));
	assert.deepEqual(r.response.teamInfo.members, [
		{ steamId: "76561198000000001", name: "Nils", x: 100, y: 4000, online: false, alive: true, deathTime: 0 },
	]);
});

test("view: an entity with a player and a held item, pivots, packed and unpacked repeated fields, defaults", () => {
	const held = msg(
		10,
		Buffer.concat([
			vint(1, 1543342082),
			vint(2, 2),
			msg(3, Buffer.concat([vint(1, 99), vec(2, [0.1, 0.2, 0.3])])),
		]),
	);
	const carried = msg(13, Buffer.concat([vint(1, 1978739833), vint(4, 1)]));
	const player = msg(
		12,
		Buffer.concat([
			vint(1, 1),
			packed(2, [BigInt.asUintN(64, -12n), 5n]), // wearing, packed, signed
			vint(3, 5),
			vint(6, 11), // bodyParts unpacked, one by one
			vint(6, 12),
			vint(7, 3),
			f32(8, -10),
			held,
			carried,
		]),
	);
	const ent = msg(
		5,
		Buffer.concat([
			vint(1, 5664847537399772437n), // 64-bit id
			vint(2, 3111236903),
			vec(3, [-1144.85, 3.99, 1429.7]),
			vec(4, [0, 159.4, 0]),
			str(11, "bob"),
			player,
			msg(29, Buffer.concat([f32(1, 0), f32(2, 0.7071), f32(3, 0), f32(4, 0.7071)])),
			msg(30, Buffer.from(new Float32Array([0.5, 2]).buffer)), // values, packed floats
			f32(30, 3), // and one unpacked
		]),
	);
	const view = msg(
		12,
		Buffer.concat([
			f32(1, 65),
			vec(2, [1, 2, 3]),
			vec(3, [0.3, 4.2, 0]),
			f32(4, 14.25),
			ent,
			packed(6, [7n, 8n]), // removed, packed
			vint(6, 9), // and unpacked
			f64(8, 12345.5),
		]),
	);
	const { broadcast } = P.decodeMessage(msg(2, view));
	const v = broadcast.view;
	assert.equal(v.fov, 65);
	approx(v.hour, 14.25);
	assert.equal(v.time, 12345.5);
	assert.equal(v.all, false);
	assert.deepEqual(v.removed, ["7", "8", "9"]);
	const e = v.ents[0];
	assert.equal(e.id, "5664847537399772437");
	assert.equal(e.prefab, 3111236903);
	approx(e.p[0], -1144.85);
	assert.equal(e.scale, 1, "omitted scale defaults to 1");
	assert.equal(e.health, 1, "omitted health defaults to 1");
	assert.equal(e.grade, 0);
	assert.equal(e.skin, "0");
	assert.equal(e.name, "bob");
	assert.equal(e.player, true);
	assert.deepEqual(e.pl.wearing, [-12, 5]);
	assert.deepEqual(e.pl.bodyParts, [11, 12]);
	assert.equal(e.pl.pose, 1);
	assert.equal(e.pl.modelFlags, 5);
	assert.equal(e.pl.skinSet, 3);
	approx(e.pl.lookPitch, -10);
	assert.equal(e.pl.held.prefab, 1543342082);
	assert.equal(e.pl.held.flags, 2);
	assert.equal(e.pl.held.attachments[0].prefab, 99);
	approx(e.pl.held.attachments[0].p[2], 0.3);
	assert.deepEqual(e.pl.carried, [{ prefab: 1978739833, flags: 0, attachments: [], holstered: true }]);
	assert.equal(e.pivots.length, 1);
	approx(e.pivots[0][3], 0.7071);
	assert.deepEqual(e.values, [0.5, 2, 3]);
});

test("entity: optional fields are absent when the server sent none", () => {
	const e = P.decodeEntity(Buffer.concat([vint(1, 1), vint(2, 42)]));
	assert.deepEqual(e, {
		id: "1",
		prefab: 42,
		p: [0, 0, 0],
		r: [0, 0, 0],
		scale: 1,
		flags: 0,
		grade: 0,
		skin: "0",
		ms: "0",
		variant: 0,
		health: 1,
	});
});

test("trees and rays broadcasts", () => {
	const cell = msg(4, Buffer.concat([vint(1, 1675), vint(2, 3), packed(3, [10n, 20n]), msg(5, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]))]));
	const trees = msg(11, Buffer.concat([f32(1, 100), vint(2, 45), f32(3, 500), cell, vint(6, 12), vint(6, 13)]));
	const rays = msg(10, Buffer.concat([vint(2, 600), msg(3, Buffer.from([0, 1, 2])), vint(10, 3000)]));
	const { broadcast } = P.decodeMessage(msg(2, Buffer.concat([trees, rays])));
	assert.deepEqual(broadcast.trees, {
		cellSize: 100,
		gridSize: 45,
		radius: 500,
		generation: 0,
		cells: [{ index: 1675, version: 3, prefabIds: [10, 20], trees: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9]).toString("base64") }],
		dropped: [12, 13],
	});
	assert.deepEqual(broadcast.rays, { n: 3000, o: 600, d: Buffer.from([0, 1, 2]).toString("base64") });
});

test("truncated input throws instead of reading garbage", () => {
	assert.throws(() => fields(Buffer.from([tag(5, 2)[0], 10, 1, 2])));
	assert.throws(() => fields(Buffer.from([0x80])));
});
