// Keep push-receiver's retry ladder alive across a failed check-in.
//
// The library reconnects like this:
//
//     _retry() {
//       this._destroy();
//       this._retryTimeout = setTimeout(this.connect.bind(this), timeout);
//     }
//
// `connect()` is async and awaits `this._checkIn()`, an HTTPS POST to Google's
// check-in endpoint. There is no `.catch` on that setTimeout, so a rejection —
// a 5xx from Google, a reset TLS connection — becomes an unhandled rejection,
// which node-bot deliberately logs without treating as fatal. And by then the
// retry timeout has already fired and `_socket` is null, so **no further retry
// is ever scheduled**. The client is dead and still sitting in
// `BotManager.fcmConnections`, where `getFCMState` reports "listening" purely
// because the map entry exists. The user's pairings and Smart Alarm raid alerts
// stop for good.
//
// Nothing healed it either: `restoreFCMListeners` only runs on a node-bot to
// backend websocket reconnect, so on a stable stack the outage lasted until the
// next redeploy.
//
// Reconnects are not rare — Google closes a stream deliberately about twice per
// ten hours per listener (measured, see mcsHeartbeat.js) — so every one of them
// was a roll of the dice.
//
// Install AFTER the destroy guard: this wrapper needs to sit outside it, so a
// rejection from the guarded connect reaches this catch.

const { makeLog } = require("../util/log.js");

const log = makeLog("fcm").child("retry-guard");

let installed = false;

function installRetryGuard(Client) {
	if (installed || !Client || !Client.prototype) return false;
	const wrappedConnect = Client.prototype.connect;
	if (typeof wrappedConnect !== "function" || typeof Client.prototype._retry !== "function") {
		return false;
	}

	Client.prototype.connect = async function retryingConnect(...args) {
		try {
			return await wrappedConnect.apply(this, args);
		} catch (err) {
			// A deliberate teardown is not a failure to retry from.
			if (this.__rpmDestroyed) return undefined;
			log.warn(
				`fcm connect failed for user ${this.rpmUserId || "unknown"} (${err && err.message}) - re-arming the retry`,
			);
			this.rpmLive = false;
			// _retry() destroys what is left and schedules the next attempt with
			// the library's own backoff, which is the ladder that was dropped.
			this._retry();
			return undefined;
		}
	};

	installed = true;
	return true;
}

function resetForTests() {
	installed = false;
}

module.exports = { installRetryGuard, resetForTests };
