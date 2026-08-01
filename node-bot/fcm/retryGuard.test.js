const { test } = require("node:test");
const assert = require("node:assert/strict");
const { installRetryGuard, resetForTests } = require("./retryGuard.js");
const { installDestroyGuard, resetForTests: resetDestroy } = require("./destroyGuard.js");

// push-receiver's _retry() does `setTimeout(this.connect.bind(this), t)` with no
// .catch, and connect() awaits an HTTPS check-in against Google. A rejection
// there became an unhandled rejection AND left no further retry scheduled: the
// client sat dead in fcmConnections while getFCMState reported "listening", and
// the only healer runs on a backend websocket reconnect. On a stable stack the
// user's raid alarms stayed dead until the next redeploy.

function fakeClientClass({ failTimes = 0 } = {}) {
	return class FakeClient {
		constructor() {
			this._socket = null;
			this.attempts = 0;
			this.retries = 0;
			this.failsLeft = failTimes;
			this.rpmUserId = "u1";
		}
		async connect() {
			this.attempts += 1;
			if (this.failsLeft > 0) {
				this.failsLeft -= 1;
				throw new Error("check-in rejected");
			}
			this._socket = { alive: true };
		}
		_retry() {
			this.retries += 1;
		}
		destroy() {
			this._destroy();
		}
		_destroy() {
			this._socket = null;
		}
	};
}

test("a rejected check-in re-arms the retry instead of ending the chain", async () => {
	resetForTests();
	const FakeClient = fakeClientClass({ failTimes: 1 });
	assert.equal(installRetryGuard(FakeClient), true);
	const client = new FakeClient();

	await client.connect();

	assert.equal(client.retries, 1, "without this the listener is dead forever");
	assert.equal(client.rpmLive, false);
});

test("the rejection does not escape as an unhandled rejection", async () => {
	resetForTests();
	const FakeClient = fakeClientClass({ failTimes: 1 });
	installRetryGuard(FakeClient);
	const client = new FakeClient();

	await assert.doesNotReject(() => client.connect());
});

test("a deliberate teardown is not retried", async () => {
	resetForTests();
	const FakeClient = fakeClientClass({ failTimes: 1 });
	installRetryGuard(FakeClient);
	const client = new FakeClient();
	client.__rpmDestroyed = true;

	await client.connect();

	assert.equal(client.retries, 0);
});

test("a successful connect is untouched", async () => {
	resetForTests();
	const FakeClient = fakeClientClass();
	installRetryGuard(FakeClient);
	const client = new FakeClient();

	await client.connect();

	assert.ok(client._socket);
	assert.equal(client.retries, 0);
});

// The two prototype patches both wrap connect(). The retry guard has to sit
// OUTSIDE the destroy guard or a rejection never reaches its catch.
test("stacked with the destroy guard, both behaviours survive", async () => {
	resetDestroy();
	resetForTests();
	const FakeClient = fakeClientClass({ failTimes: 1 });
	installDestroyGuard(FakeClient);
	installRetryGuard(FakeClient);

	const failing = new FakeClient();
	await failing.connect();
	assert.equal(failing.retries, 1, "destroy guard must not swallow the rejection");

	const destroyed = new FakeClient();
	destroyed.destroy();
	await destroyed.connect();
	assert.equal(destroyed.attempts, 0, "destroy guard must still short-circuit");
	assert.equal(destroyed.retries, 0);
});

test("a class without the methods is declined rather than broken", () => {
	resetForTests();
	assert.equal(installRetryGuard(null), false);
	assert.equal(installRetryGuard(function () {}), false);
});
