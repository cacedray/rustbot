// Make push-receiver's destroy() stick.
//
// `@liamcottle/push-receiver` 0.0.3 has no destroyed flag. `_destroy()` clears
// the retry timeout and tears down `this._socket` / `this._parser` ONLY IF THEY
// ARE NON-NULL, and `connect()` looks like this:
//
//     async connect() {
//       await Client.init();
//       await this._checkIn();     // <- a real HTTPS POST to Google, 100-500ms
//       this._connect();           // <- builds a brand-new TLS socket
//       ...
//     }
//
// After `_retry()` fires, the socket and parser are already null and the timeout
// has already gone off. So a destroy() landing inside that check-in window does
// LITERALLY NOTHING, and connect() then carries on and builds a fresh socket
// with a fresh parser, logging in with the same androidId and securityToken and
// keeping its ON_DATA_RECEIVED subscription.
//
// The caller believes it destroyed that client. BotManager has already deleted
// it from `fcmConnections` and installed a replacement, so the survivor is
// invisible: shutdown() cannot find it, /healthz and /stats do not count it, and
// it reconnects forever. Every pairing push and every Smart Alarm raid alert for
// that user is then handled TWICE — two "Raid Alert" lines in team chat and
// Discord, two device-pairing registrations.
//
// Same class of bug as the one fcmStartTokens closed, but reached through the
// library's own retry path, which fcmStartTokens does not cover.
//
// The fix is two wrappers: destroy() records that it happened, and connect()
// re-checks after its awaits and reaps anything it just built.

const { makeLog } = require("../util/log.js");

const log = makeLog("fcm").child("destroy-guard");

const DESTROYED = "__rpmDestroyed";

let installed = false;

function installDestroyGuard(Client) {
	if (installed || !Client || !Client.prototype) return false;
	const originalConnect = Client.prototype.connect;
	const originalDestroy = Client.prototype.destroy;
	if (typeof originalConnect !== "function" || typeof originalDestroy !== "function") {
		return false;
	}

	Client.prototype.destroy = function guardedDestroy(...args) {
		this[DESTROYED] = true;
		return originalDestroy.apply(this, args);
	};

	Client.prototype.connect = async function guardedConnect(...args) {
		// Destroyed before this ever started: a retry timeout that had already
		// fired when destroy() cleared it.
		if (this[DESTROYED]) return undefined;
		const result = await originalConnect.apply(this, args);
		// Destroyed DURING the check-in. The socket exists now and nobody holds a
		// reference to it, so reap it here — _destroy() removes the socket's own
		// 'close' listener before destroying it, which is what stops this
		// becoming another retry.
		if (this[DESTROYED]) {
			log.info(
				`reaping an fcm client that finished connecting after it was destroyed (user ${this.rpmUserId || "unknown"})`,
			);
			this._destroy();
			this.rpmLive = false;
		}
		return result;
	};

	installed = true;
	return true;
}

// Tests install onto throwaway classes; the module-level latch would otherwise
// let only the first of them through.
function resetForTests() {
	installed = false;
}

module.exports = { installDestroyGuard, resetForTests, DESTROYED };
