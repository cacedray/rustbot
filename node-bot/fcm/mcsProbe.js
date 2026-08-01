// MCS stanza probe — WHY the FCM push socket dies every ~28 minutes.
//
// Prod logs a `warn` "push DISCONNECTED" per listener roughly every 28 min, each
// followed by a reconnect ~1.1s later (the library's first retry backoff). Nothing
// is lost — Google replays its buffered tail on the next login and stalePush.js
// filters it — but every reconnect costs a GCM check-in POST to Google, and that
// cost scales linearly with linked accounts. Worth knowing whether it is avoidable.
//
// The hypothesis: `@liamcottle/push-receiver` 0.0.3 has NO heartbeat support.
// parser.js decodes HeartbeatPing/HeartbeatAck perfectly well, but client.js
// `_onMessage` handles only kLoginResponseTag and kDataMessageStanzaTag — so a
// server ping is decoded and dropped without an ack, and Google closes the stream
// on its heartbeat timeout. The login also sends `adaptiveHeartbeat: false` and no
// ping of its own.
//
// That is a GUESS until measured. The competing explanation is that Google simply
// caps connection lifetime and no ack would change anything. This module answers it
// WITHOUT waiting out a 28-minute cycle, because LoginResponse carries
// `heartbeat_config.interval_ms` (mcs.proto field 7) and that arrives milliseconds
// after every login. If the configured interval equals the observed close cycle,
// the timeout explanation is confirmed and acking is worth building.
//
// OBSERVATION ONLY. It never writes to the socket, never swallows a message, and
// never changes routing. Every hook is wrapped so a probe bug cannot take push
// delivery down with it — this subsystem already caused one silent 2-day prod
// blackout (2026-07-22, `9f94530`) and the lesson was that instrumentation must be
// ADDITIVE, never a rewrite of the handler it observes.
//
// Off unless FCM_MCS_PROBE is set, so shipping it is inert everywhere but dev.

const { makeLog } = require("../util/log.js");

const log = makeLog("fcm-probe");

// Tag -> name, from push-receiver/src/constants.js (kMCSVersion 41 wire tags).
// Inlined rather than derived: the census must still name a tag the library has
// no constant for, which is exactly the case worth seeing in the log.
const TAG_NAMES = {
	0: "HeartbeatPing",
	1: "HeartbeatAck",
	2: "LoginRequest",
	3: "LoginResponse",
	4: "Close",
	5: "MessageStanza",
	6: "PresenceStanza",
	7: "IqStanza",
	8: "DataMessageStanza",
	9: "BatchPresenceStanza",
	10: "StreamErrorStanza",
	11: "HttpRequest",
	12: "HttpResponse",
	13: "BindAccountRequest",
	14: "BindAccountResponse",
	15: "TalkMetadata",
};

const HEARTBEAT_PING = 0;
const HEARTBEAT_ACK = 1;
const LOGIN_RESPONSE = 3;
const CLOSE = 4;
const STREAM_ERROR = 10;

function tagName(tag) {
	return TAG_NAMES[tag] || `tag${tag}`;
}

// protobufjs keeps whatever the .proto declared, and mcs.proto is snake_case —
// but a decoded message can surface camelCase depending on how it was built, and
// guessing wrong here would silently report "no heartbeat config" on a connection
// that had one. Read both spellings.
function pick(obj, ...names) {
	if (!obj) return undefined;
	for (const n of names) {
		if (obj[n] !== undefined && obj[n] !== null) return obj[n];
	}
	return undefined;
}

function formatDuration(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "unknown";
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

// "LoginResponse=1 HeartbeatPing=2" — ordered by tag so two connections' censuses
// line up column-wise in the log and a missing stanza type is obvious by eye.
function formatCensus(counts) {
	const tags = Object.keys(counts || {})
		.map(Number)
		.filter((t) => counts[t] > 0)
		.sort((a, b) => a - b);
	if (!tags.length) return "none";
	return tags.map((t) => `${tagName(t)}=${counts[t]}`).join(" ");
}

// The one line that answers the question, built from a finished connection.
// Pure so the interesting combinations are testable without a socket: a clean
// heartbeat timeout, an eviction (Close/StreamError, short life), and the
// "Google just caps lifetime" case all render distinguishably.
function verdictFor(state) {
	const pings = (state.counts && state.counts[HEARTBEAT_PING]) || 0;
	const closes = (state.counts && state.counts[CLOSE]) || 0;
	const errors = (state.counts && state.counts[STREAM_ERROR]) || 0;
	const parts = [];

	if (pings > 0) {
		parts.push(
			`${pings} heartbeat ping(s) arrived and were NOT acked -> acking is very likely the fix`,
		);
	} else {
		parts.push(
			"NO heartbeat ping ever arrived -> an ack would have had nothing to answer",
		);
	}
	if (closes > 0) parts.push(`server sent Close x${closes}`);
	if (errors > 0) parts.push(`server sent StreamError x${errors}`);
	if (state.heartbeatIntervalMs) {
		const lived = state.endedAt - state.startedAt;
		const ratio = lived / state.heartbeatIntervalMs;
		parts.push(
			`lived ${ratio.toFixed(2)}x the advertised heartbeat interval`,
		);
	}
	return parts.join("; ");
}

function newState(now) {
	return {
		startedAt: now,
		endedAt: null,
		counts: {},
		heartbeatIntervalMs: null,
		firstPingAt: null,
	};
}

let installed = false;

// Patch the PROTOTYPE, and do it before any client is constructed.
//
// client.js's constructor does `this._onMessage = this._onMessage.bind(this)`,
// which resolves through the prototype at construction time and stores a bound
// OWN property. So a prototype patch applied first is picked up by every client
// and every reconnect (each reconnect rebuilds the parser, not the client), while
// a patch applied after construction would be invisible. This is also why the
// probe needs no edit inside node_modules and survives npm install.
function installMcsProbe(Client) {
	if (installed || !Client || !Client.prototype) return false;
	if (!process.env.FCM_MCS_PROBE) return false;

	const original = Client.prototype._onMessage;
	if (typeof original !== "function") {
		log.warn(
			"cannot install: push-receiver Client has no _onMessage - library shape changed, probe disabled",
		);
		return false;
	}

	Client.prototype._onMessage = function patchedOnMessage(message) {
		// Observation first, and never at the expense of delivery: if anything in
		// here throws, the real handler must still run.
		try {
			recordStanza(this, message);
		} catch (err) {
			log.warn("probe record failed (delivery unaffected):", err.message);
		}
		return original.call(this, message);
	};

	installed = true;
	const target = process.env.FCM_PROBE_USER;
	log.info(
		`installed on push-receiver Client (observation only, no socket writes)` +
			(target ? ` - target user ${target}` : " - watching every listener"),
	);
	return true;
}

function recordStanza(client, message) {
	const state = client.__mcsProbe;
	if (!state) return;
	const tag = message && message.tag;
	const object = (message && message.object) || {};
	state.counts[tag] = (state.counts[tag] || 0) + 1;

	const user = client.rpmUserId || "unknown";
	const since = formatDuration(Date.now() - state.startedAt);

	if (tag === LOGIN_RESPONSE) {
		// The instant answer. No waiting for a close to learn the interval.
		const cfg = pick(object, "heartbeat_config", "heartbeatConfig");
		const intervalMs = pick(cfg, "interval_ms", "intervalMs");
		if (intervalMs) state.heartbeatIntervalMs = Number(intervalMs);
		const settings = (pick(object, "setting") || [])
			.map((s) => `${s.name}=${s.value}`)
			.join(",");
		log.info(
			`LoginResponse (user ${user}) heartbeat_config=${
				cfg ? JSON.stringify(cfg) : "ABSENT"
			} intervalMs=${intervalMs ?? "none"}` +
				`${state.heartbeatIntervalMs ? ` (${formatDuration(state.heartbeatIntervalMs)})` : ""}` +
				` settings=[${settings}]`,
		);
		return;
	}

	if (tag === HEARTBEAT_PING) {
		if (!state.firstPingAt) state.firstPingAt = Date.now();
		// Says nothing about whether it gets answered: mcsHeartbeat.js owns the ack
		// and logs its own line right after this one. Until 2026-08-01 this line
		// asserted "the library does NOT ack this", which the fix made false.
		log.warn(
			`HeartbeatPing received (user ${user}) at +${since} ` +
				`(stream_id=${pick(object, "stream_id", "streamId") ?? "?"} ` +
				`last_stream_id_received=${pick(object, "last_stream_id_received", "lastStreamIdReceived") ?? "?"})`,
		);
		return;
	}

	if (tag === HEARTBEAT_ACK) {
		log.info(`HeartbeatAck received (user ${user}) at +${since}`);
		return;
	}

	if (tag === CLOSE) {
		log.warn(
			`Close stanza received (user ${user}) at +${since} - the server is ending this stream deliberately`,
		);
		return;
	}

	if (tag === STREAM_ERROR) {
		log.warn(
			`StreamError received (user ${user}) at +${since}: ${JSON.stringify(object)}`,
		);
		return;
	}

	// Data stanzas are counted, never logged: FCMListener already prints every
	// arrival, and duplicating that would bury the heartbeat lines this exists for.
}

// Called by FCMListener for each client it builds. Attaches ADDITIONAL connect and
// disconnect listeners rather than touching the existing ones — EventEmitter fans
// to all of them, and leaving the originals untouched is the whole point.
function watchClient(client, userId) {
	if (!installed || !client) return false;

	const target = process.env.FCM_PROBE_USER;
	if (target && String(userId) !== String(target)) return false;

	const isTarget = !!target;
	let armed = false;

	client.on("connect", () => {
		try {
			client.__mcsProbe = newState(Date.now());
			if (!armed) {
				armed = true;
				// The line the user is watching for. Deliberately on `connect` and
				// not at boot: it means a real listener finished logging in, not
				// merely that the flag is set.
				log.warn(
					`=== MCS PROBE ARMED === user ${userId}${isTarget ? " (TARGET)" : ""} is connected. ` +
						`Watching heartbeat/close stanzas; a census follows every disconnect.`,
				);
			}
		} catch (err) {
			log.warn("probe connect hook failed:", err.message);
		}
	});

	client.on("disconnect", () => {
		try {
			const state = client.__mcsProbe;
			if (!state) return;
			state.endedAt = Date.now();
			log.warn(
				`connection ENDED (user ${userId}) lifetime=${formatDuration(
					state.endedAt - state.startedAt,
				)} advertisedHeartbeat=${
					state.heartbeatIntervalMs
						? formatDuration(state.heartbeatIntervalMs)
						: "unknown"
				} | stanzas: ${formatCensus(state.counts)} | ${verdictFor(state)}`,
			);
			client.__mcsProbe = null;
		} catch (err) {
			log.warn("probe disconnect hook failed:", err.message);
		}
	});

	return true;
}

module.exports = {
	installMcsProbe,
	watchClient,
	// exported for tests
	formatCensus,
	formatDuration,
	verdictFor,
	tagName,
	pick,
};
