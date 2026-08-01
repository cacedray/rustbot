// Answer Google's MCS heartbeat so the push socket stops dying every ~28 minutes.
//
// MEASURED, not guessed (10h / 23 connections on dev, 2026-08-01, mcsProbe.js):
//
//     HeartbeatPing arrives   at +26m30s   19 of 19 times, to the second
//     connection closes       at +27m34s   identical every time
//                             ---------
//     the server's ack window  ~64 seconds
//
// `@liamcottle/push-receiver` 0.0.3 has no heartbeat support: parser.js decodes
// HeartbeatPing/HeartbeatAck fine, but client.js `_onMessage` handles only
// kLoginResponseTag and kDataMessageStanzaTag, so the ping is decoded and dropped.
// Google waits out its window and closes. 19 pings produced 19 closes, 1:1.
//
// It is an IDLE timer, not a lifetime cap: the two long-lived connections in that
// run were pinged at +41m23s and +51m57s and both had carried data stanzas, so
// incoming traffic restarts the countdown. `heartbeat_config` was ABSENT on every
// single login and `setting` always empty, so the server dictates no interval —
// that absence looked at first like evidence AGAINST a heartbeat and is not.
//
// Only the ~2-per-10h deliberate `Close` stanzas survive this fix (Google moving
// the stream); expect roughly a 90% cut in reconnects, and with them the GCM
// check-in POST each reconnect costs — which is the part that scales with users.
//
// This one DOES write to the socket, which is why it lives here and not in
// mcsProbe.js: that module is deliberately observation-only and stays that way.
// Enabled by default; set FCM_MCS_ACK=0 to kill it without a deploy.

const path = require("path");
const { makeLog } = require("../util/log.js");

const log = makeLog("fcm-hb");

const HEARTBEAT_PING = 0;
const HEARTBEAT_ACK = 1;
const LOGIN_RESPONSE = 3;

// Two traps, both found by encoding this for real before trusting it:
//
// 1. protobufjs is push-receiver's OWN dependency and npm did not flatten it
//    (it sits in push-receiver/node_modules/protobufjs), so it has to be
//    resolved THROUGH that package rather than required by bare name.
// 2. protobufjs normalises proto field names to camelCase. mcs.proto declares
//    `last_stream_id_received`, but the type only knows `lastStreamIdReceived`.
//    Encoding with the snake_case spelling yields an EMPTY message and
//    `verify()` still returns ok — a silently wrong ack with nothing to catch it.
function loadAckType() {
	const clientPath = require.resolve("@liamcottle/push-receiver/src/client");
	const pkgDir = path.dirname(clientPath);
	const protobuf = require(require.resolve("protobufjs", { paths: [pkgDir] }));
	const root = protobuf.loadSync(path.join(pkgDir, "mcs.proto"));
	return root.lookupType("mcs_proto.HeartbeatAck");
}

// [tag][varint length][payload] — the MCS version byte rides only on the login
// packet (see client.js `_loginBuffer`), never on a mid-stream message.
function encodeHeartbeatAck(AckType, lastStreamIdReceived) {
	const body = { lastStreamIdReceived };
	const err = AckType.verify(body);
	if (err) throw new Error(`HeartbeatAck verify failed: ${err}`);
	return Buffer.concat([
		Buffer.from([HEARTBEAT_ACK]),
		Buffer.from(AckType.encodeDelimited(body).finish()),
	]);
}

// The stream counter the ack reports. mcs.proto: "stream_id: no longer sent by
// server, each side keeps a counter" — and the observed pings carry neither id,
// so ours is the only source. LoginResponse is the first stanza of every new
// stream, which is what makes it the reset point: the client persists across
// reconnects (only the socket and parser are rebuilt), so without this the count
// would keep climbing across connections and report an id the server never sent.
function nextStreamCount(prev, tag) {
	if (tag === LOGIN_RESPONSE) return 1;
	return (prev || 0) + 1;
}

let installed = false;

function installHeartbeatAck(Client) {
	if (installed || !Client || !Client.prototype) return false;
	if (process.env.FCM_MCS_ACK === "0") {
		log.warn("heartbeat ack DISABLED by FCM_MCS_ACK=0 - sockets will keep dying at ~27m34s");
		return false;
	}

	const original = Client.prototype._onMessage;
	if (typeof original !== "function") {
		log.warn(
			"cannot install: push-receiver Client has no _onMessage - library shape changed, ack disabled",
		);
		return false;
	}

	let AckType;
	try {
		AckType = loadAckType();
	} catch (err) {
		// Never fatal. A push socket that reconnects every 28 minutes still
		// delivers everything; one that throws on load delivers nothing.
		log.error(
			"cannot load HeartbeatAck type, ack disabled (delivery unaffected):",
			err.message,
		);
		return false;
	}

	Client.prototype._onMessage = function patchedOnMessage(message) {
		try {
			const tag = message && message.tag;
			this.__mcsStreamCount = nextStreamCount(this.__mcsStreamCount, tag);
			if (tag === HEARTBEAT_PING) {
				sendAck(this, AckType, this.__mcsStreamCount);
			}
		} catch (err) {
			log.warn("heartbeat handling failed (delivery unaffected):", err.message);
		}
		return original.call(this, message);
	};

	installed = true;
	log.info("heartbeat ack installed - answering Google's MCS ping");
	return true;
}

function sendAck(client, AckType, streamId) {
	const socket = client._socket;
	const user = client.rpmUserId || "unknown";
	if (!socket || socket.destroyed || !socket.writable) {
		log.warn(
			`heartbeat ping arrived for user ${user} but the socket is already gone - cannot ack`,
		);
		return false;
	}
	const buf = encodeHeartbeatAck(AckType, streamId);
	socket.write(buf, (err) => {
		if (err) log.warn(`heartbeat ack write failed (user ${user}):`, err.message);
	});
	// Logged on purpose: this line next to a connection that outlives 27m34s is
	// the whole proof the fix works, and it is 2 lines an hour per listener.
	log.info(
		`heartbeat ack SENT (user ${user}) lastStreamIdReceived=${streamId} bytes=${buf.toString("hex")}`,
	);
	return true;
}

module.exports = {
	installHeartbeatAck,
	// exported for tests
	encodeHeartbeatAck,
	nextStreamCount,
	loadAckType,
};
