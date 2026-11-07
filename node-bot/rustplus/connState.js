// One connection state per bot (docs/rustplus-relay.md section 5), derived
// from facts the bot already holds. Pure: the bot gathers the facts, this
// file decides the state and words the operator detail, and stepConnState
// stamps `since` so the bot can log each TRANSITION exactly once.
//
// The state is what the web maps to user copy, so the order of the checks
// below is the product decision of "which problem do we tell the user about
// first". The rule is: the problem the bot cannot get past wins. A tripped
// gate beats everything for relay bots (nothing can be dialled); a server
// that refuses the pairing beats a healthy socket (Rust+ has no login, so
// the socket is happy while every request is refused); a live socket beats
// a token problem (the relay only reads the token at the upgrade).
//
//   connected        socket up, pairing not refused
//   connecting       first dial in flight, or down for under 60s
//   server_offline   BattleMetrics says the game server is not online
//   relink_needed    account token missing, expired, or refused (403)
//   repair_needed    no relay id (legacy bot on an updated server, or no
//                    address at all)
//   pairing_rejected getInfo -> not_found (the existing latch)
//   account_busy     the Steam account already holds its relay sockets
//   relay_paused     the relay gate is closed
//   down             anything else

const CONNECT_GRACE_MS = 60 * 1000;

const STATES = Object.freeze([
	"connected",
	"connecting",
	"server_offline",
	"relink_needed",
	"repair_needed",
	"pairing_rejected",
	"account_busy",
	"relay_paused",
	"down",
]);

// A consecutive-hang-up streak this long on the direct route means the game
// server took the relay-only hotfix.
const DIRECT_HANGUP_REPAIR_STREAK = 3;

function secs(ms) {
	return `${Math.max(0, Math.round(ms / 1000))}s`;
}

/**
 * facts:
 *   route            "relay" | "direct" | "none"
 *   now              epoch ms
 *   connected        socket open
 *   pairingRejected  the getInfo latch holds; pairingDetail words it
 *   gateOpen         relay gate open (relay route only); gateDetail
 *   token            relay only: {state: "ok"|"missing"|"expiring"|"rejected",
 *                    status?, detail}
 *   accountBusy      relay only: the account's socket slots are taken
 *   maxSockets       the cap, for the wording
 *   directHangups    consecutive direct hang-ups
 *   downSince        epoch ms of the current outage, or null
 *   lastFailure      {kind, detail, definitive} of the newest dial failure
 *   serverStatus     "online" | "offline" | "unknown" | null (BM answer)
 *   bmStatus         the raw BM status string, for the wording
 *
 * Returns {state, detail, serverStatus}.
 */
function deriveConnState(f) {
	const facts = f || {};
	const serverStatus = facts.serverStatus || null;
	const out = (state, detail) => ({ state, detail, serverStatus });
	const route = facts.route || "none";

	if (route === "none") {
		return out(
			"repair_needed",
			"bot has neither a relay server id nor an ip/port - pair the server again in game",
		);
	}
	if (route === "relay" && facts.gateOpen === false) {
		return out("relay_paused", facts.gateDetail || "relay gate is closed");
	}
	if (facts.pairingRejected) {
		return out(
			"pairing_rejected",
			facts.pairingDetail || "the game server refuses this bot's Rust+ pairing",
		);
	}
	if (facts.connected) {
		return out("connected", `socket up via ${route}`);
	}
	if (route === "relay" && facts.token && facts.token.state !== "ok") {
		// 401 is the one token refusal the table files under "down": it says
		// our auth subprotocol was unreadable, which no relink fixes.
		if (facts.token.state === "rejected" && Number(facts.token.status) === 401) {
			return out("down", facts.token.detail || "relay refused the auth subprotocol (HTTP 401)");
		}
		return out("relink_needed", facts.token.detail || "account token missing or expired");
	}
	if (route === "relay" && facts.accountBusy) {
		return out(
			"account_busy",
			`this Steam account already holds ${facts.maxSockets || 2} relay sockets - stop another bot`,
		);
	}
	if (route === "direct" && (facts.directHangups || 0) >= DIRECT_HANGUP_REPAIR_STREAK) {
		return out(
			"repair_needed",
			`direct port closed the upgrade ${facts.directHangups} times in a row - the server ` +
				"took the relay-only hotfix; pair it again in game to get a relay id",
		);
	}
	const failure = facts.lastFailure || null;
	if (failure && failure.definitive) {
		return out("down", failure.detail || "dial refused");
	}
	const downFor =
		facts.downSince == null ? null : (facts.now || Date.now()) - facts.downSince;
	if (downFor == null || downFor < CONNECT_GRACE_MS) {
		return out(
			"connecting",
			downFor == null
				? "first dial in flight"
				: `down for ${secs(downFor)}${failure ? ` (${failure.detail})` : ""}`,
		);
	}
	if (serverStatus === "offline") {
		return out(
			"server_offline",
			`BattleMetrics lists the game server as ${facts.bmStatus || "not online"}`,
		);
	}
	const why = failure ? failure.detail : "socket down";
	return out(
		"down",
		serverStatus === "online"
			? `${why} - while BattleMetrics says the server is online`
			: why,
	);
}

/**
 * Advance the stored state. `prev` is the bot's last conn object (or null).
 * Returns {conn, changed} where conn is the contract shape
 *   {state, route, since, detail, serverStatus}
 * and `changed` is true only when the STATE changed (the transition the bot
 * logs). A changed detail inside the same state keeps `since`.
 */
function stepConnState(prev, derived, route, now) {
	const changed = !prev || prev.state !== derived.state || prev.route !== route;
	return {
		changed,
		conn: {
			state: derived.state,
			route,
			since: changed ? now : prev.since,
			detail: derived.detail,
			serverStatus: derived.serverStatus || null,
		},
	};
}

// BattleMetrics' answer for GET /v1/servers/{id} -> our three values.
// `attributes.status` "online" -> online; any other string -> offline;
// nothing readable -> unknown.
function bmServerStatus(body) {
	const status =
		body && body.data && body.data.attributes && body.data.attributes.status;
	if (typeof status !== "string" || !status) return { serverStatus: "unknown", bmStatus: null };
	return {
		serverStatus: status === "online" ? "online" : "offline",
		bmStatus: status,
	};
}

module.exports = {
	STATES,
	CONNECT_GRACE_MS,
	DIRECT_HANGUP_REPAIR_STREAK,
	deriveConnState,
	stepConnState,
	bmServerStatus,
};
