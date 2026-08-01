const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installDestroyGuard, resetForTests } = require("./destroyGuard.js");

// push-receiver 0.0.3 has no destroyed flag, and _destroy() only tears down a
// socket and parser that already exist. connect() awaits a real HTTPS check-in
// against Google BEFORE building either, so a destroy inside that window does
// nothing and connect goes on to build a live socket that nobody holds a
// reference to: not in fcmConnections, invisible to shutdown(), uncounted by
// /healthz, reconnecting forever, and handling every pairing and raid alert a
// second time.

// A faithful stand-in for the parts of the library that matter: connect awaits
// something before building anything, and _destroy is a no-op until it does.
function fakeClientClass() {
	return class FakeClient {
		constructor() {
			this._socket = null;
			this.checkInGate = null;
			this.destroys = 0;
			this.connects = 0;
		}
		async connect() {
			if (this.checkInGate) await this.checkInGate;
			this._socket = { alive: true };
			this.connects += 1;
		}
		destroy() {
			this._destroy();
		}
		_destroy() {
			this.destroys += 1;
			if (this._socket) {
				this._socket.alive = false;
				this._socket = null;
			}
		}
	};
}

test("a destroy during the check-in still ends up with no socket", async () => {
	resetForTests();
	const FakeClient = fakeClientClass();
	assert.equal(installDestroyGuard(FakeClient), true);

	const client = new FakeClient();
	let releaseCheckIn;
	client.checkInGate = new Promise((r) => {
		releaseCheckIn = r;
	});

	const connecting = client.connect();
	client.destroy(); // lands mid-check-in: the old code did nothing at all
	releaseCheckIn();
	await connecting;

	assert.equal(client._socket, null, "a client nobody holds must not be left connected");
	assert.equal(client.rpmLive, false);
});

test("a retry that fires after a destroy never connects", async () => {
	resetForTests();
	const FakeClient = fakeClientClass();
	installDestroyGuard(FakeClient);

	const client = new FakeClient();
	client.destroy();
	await client.connect(); // what the library's _retry timeout does

	assert.equal(client.connects, 0);
	assert.equal(client._socket, null);
});

test("an ordinary connect is untouched", async () => {
	resetForTests();
	const FakeClient = fakeClientClass();
	installDestroyGuard(FakeClient);

	const client = new FakeClient();
	await client.connect();

	assert.equal(client.connects, 1);
	assert.ok(client._socket);
	assert.equal(client.destroys, 0);
});

test("destroy stays idempotent", async () => {
	resetForTests();
	const FakeClient = fakeClientClass();
	installDestroyGuard(FakeClient);

	const client = new FakeClient();
	await client.connect();
	client.destroy();
	client.destroy();

	assert.equal(client._socket, null);
	assert.equal(client.destroys, 2, "the wrapper must not swallow the second call");
});

test("installing twice is refused, so the wrappers cannot stack", () => {
	resetForTests();
	assert.equal(installDestroyGuard(fakeClientClass()), true);
	assert.equal(installDestroyGuard(fakeClientClass()), false);
});

test("a class without the methods is declined rather than broken", () => {
	resetForTests();
	assert.equal(installDestroyGuard(null), false);
	assert.equal(installDestroyGuard(function () {}), false);
});
