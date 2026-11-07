// Facepunch's Rust+ relay, as measured (docs/rustplus-relay.md section 2), and
// the classification of every way a dial can fail. Pure: no sockets, no clock
// unless one is handed in, so the whole table is unit-testable.
//
// Why this exists: Facepunch removed direct websocket connections to game
// servers' Rust+ ports (commit #168162, shipped 2026-11-06 in Steam build
// 26479619). A bot now dials
//
//   wss://companion-rust.facepunch.com/socket/{serverId}
//   subprotocols ["rustplus.auth.v1", base64url_nopad(authToken)]
//
// and speaks the unchanged Rust+ protobuf over it. `serverId` is the GUID the
// pairing push carries as `id`; `authToken` is the ACCOUNT's 14-day Steam
// companion token (the one the Link extension captures), not the per-server
// playerToken, which still rides every AppRequest.

const RELAY_HOST = "companion-rust.facepunch.com";
const RELAY_AUTH_PROTOCOL = "rustplus.auth.v1";

// A token we know expires sooner than this is never dialled with: the bot goes
// relink_needed instead (contract section 3, guard rail 4). This is also what
// keeps the accounts whose stored tokens expired weeks ago from tripping the
// gate on first deploy.
const TOKEN_MIN_REMAINING_MS = 10 * 60 * 1000;

function relayUrl(serverId) {
	return `wss://${RELAY_HOST}/socket/${encodeURIComponent(String(serverId))}`;
}

// Node's "base64url" encoding is already unpadded, which matters twice: the
// contract says no padding, and `ws` refuses a subprotocol containing "=" (its
// token grammar has no "=") with a synchronous SyntaxError.
function base64urlNoPad(text) {
	return Buffer.from(String(text), "utf8").toString("base64url");
}

function authSubprotocols(authToken) {
	return [RELAY_AUTH_PROTOCOL, base64urlNoPad(authToken)];
}

function decodeBase64url(segment) {
	// Accept both alphabets and stray padding: the token is ours to read, not
	// to validate (the relay does that), so be liberal here.
	const normal = String(segment).replace(/-/g, "+").replace(/_/g, "/");
	return Buffer.from(normal, "base64").toString("utf8");
}

/**
 * The account token's claims, or null when it is not a readable token.
 *
 * Format (measured): `base64url(json).signature`, json `{steamId, iss, exp,
 * version}` with iss/exp in epoch SECONDS and a lifetime of exactly 14 days.
 * The signature is not checked here and cannot be: only Facepunch can. A
 * decodable token can still be refused (403); a token that does not decode is
 * never sent.
 */
function decodeAuthToken(token) {
	if (typeof token !== "string" || !token) return null;
	const parts = token.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	let claims;
	let text;
	try {
		text = decodeBase64url(parts[0]);
		claims = JSON.parse(text);
	} catch {
		return null;
	}
	if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
	// A SteamID64 is 17 digits, past Number's 2^53: written as a JSON NUMBER
	// it comes out of JSON.parse with its last digits rounded off, and the
	// token would be filed under somebody else's account. So the digits are
	// read straight out of the JSON text — and that text must name exactly ONE
	// steamId key, because readers disagree on duplicates (JSON.parse and the
	// backend's Jackson keep the LAST, a scan of the text finds the FIRST): a
	// token carrying two would be filed under one account here and another
	// there.
	const raw = rawSteamIdDigits(text);
	if (raw === null) return null;
	let steamId;
	if (typeof claims.steamId === "string") {
		if (claims.steamId !== raw) return null;
		steamId = claims.steamId;
	} else if (typeof claims.steamId === "number") {
		steamId = raw;
	} else {
		return null;
	}
	const iss = Number(claims.iss);
	const exp = Number(claims.exp);
	if (!/^\d{5,20}$/.test(steamId) || !Number.isFinite(exp) || exp <= 0) {
		return null;
	}
	return {
		steamId,
		iss: Number.isFinite(iss) && iss > 0 ? iss : null,
		exp,
	};
}

// The digits of the ONE "steamId" key in a JSON text, or null when there is
// none, more than one, or its value is not plain digits. Every string token is
// decoded (so an escaped key like "steamId", which JSON.parse reads as
// steamId, is counted too); a string counts as a KEY only when a colon follows.
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;
function rawSteamIdDigits(text) {
	let count = 0;
	let digits = null;
	JSON_STRING.lastIndex = 0;
	let m;
	while ((m = JSON_STRING.exec(text))) {
		let value;
		try {
			value = JSON.parse(m[0]);
		} catch {
			return null;
		}
		if (value !== "steamId") continue;
		const after = text.slice(m.index + m[0].length);
		if (!/^\s*:/.test(after)) continue; // the VALUE "steamId", not a key
		count += 1;
		if (count > 1) return null;
		const kv = /^\s*:\s*(?:"(\d+)"|(\d+)(?=\s*[,}]))/.exec(after);
		digits = kv ? kv[1] || kv[2] : null;
	}
	return count === 1 ? digits : null;
}

// Milliseconds until the token expires (negative once it has).
function tokenRemainingMs(claims, now = Date.now()) {
	if (!claims || !Number.isFinite(claims.exp)) return -Infinity;
	return claims.exp * 1000 - now;
}

// "Can we dial with this?" — false for anything expiring within the floor.
function tokenUsable(claims, now = Date.now()) {
	return tokenRemainingMs(claims, now) >= TOKEN_MIN_REMAINING_MS;
}

// The HTTP status of a failed upgrade, from the error ws hands rustplus.js:
// `Unexpected server response: 403`. null for anything that never got an
// HTTP answer (network failures, a closed port).
function upgradeStatus(err) {
	const message = String((err && err.message) || err || "");
	const m = /Unexpected server response:\s*(\d{3})/.exec(message);
	return m ? Number(m[1]) : null;
}

const NETWORK_CODES = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENETDOWN",
	"EPIPE",
	"ECONNABORTED",
]);

// ws's own handshake verdicts on a 101 it did not like. Not in the measured
// table: it would mean the relay changed how it answers the auth subprotocol,
// which hits every bot at once — so it is treated like the table's "other
// 4xx", a protocol change that counts toward the gate.
const PROTOCOL_MESSAGES = [
	"Server sent no subprotocol",
	"Server sent an invalid subprotocol",
	"Server sent a subprotocol but none was requested",
	"Invalid Sec-WebSocket-Accept header",
	"Invalid Upgrade header",
];

const RELAY_429_BACKOFF_MS = 30 * 60 * 1000;

/**
 * One relay dial failure -> what it means (contract section 2's table).
 *
 *   kind         short machine label, logged and shown in /stats
 *   status       HTTP status of the upgrade, or null
 *   state        the connection state it implies ("down" / "relink_needed"),
 *                or null when the answer depends on BattleMetrics (404)
 *   gate         null, "refusal" or "429": whether and how it counts toward
 *                the relay gate (relayGate.js)
 *   tokenRefused true for 401/403: no redial until the account's token changes
 *   backoffMs    a floor on the next dial for this bot (429: 30 min), or null
 *   askStatus    true when a long outage should be checked against BM
 *   definitive   true when the bot should read "down" at once instead of
 *                "connecting" for its first minute
 *   detail       operator English for logs and the admin panel
 */
function classifyRelayFailure(err) {
	const status = upgradeStatus(err);
	const code = err && err.code ? String(err.code) : null;
	const message = String((err && err.message) || err || "");
	const base = {
		kind: "network",
		status,
		state: "down",
		gate: null,
		tokenRefused: false,
		backoffMs: null,
		askStatus: false,
		definitive: false,
		detail: "",
	};
	if (status === 401) {
		return {
			...base,
			kind: "http_401",
			gate: "refusal",
			tokenRefused: true,
			definitive: true,
			detail: "relay refused the auth subprotocol (HTTP 401) - a bug on our side",
		};
	}
	if (status === 403) {
		return {
			...base,
			kind: "http_403",
			state: "relink_needed",
			gate: "refusal",
			tokenRefused: true,
			definitive: true,
			detail: "relay refused the account token (HTTP 403)",
		};
	}
	if (status === 404) {
		return {
			...base,
			kind: "http_404",
			state: null,
			askStatus: true,
			detail: "relay does not know this server id (HTTP 404)",
		};
	}
	if (status === 429) {
		return {
			...base,
			kind: "http_429",
			gate: "429",
			backoffMs: RELAY_429_BACKOFF_MS,
			definitive: true,
			detail: "relay rate limited us (HTTP 429)",
		};
	}
	if (status !== null && status >= 400 && status < 500) {
		return {
			...base,
			kind: `http_${status}`,
			gate: "refusal",
			definitive: true,
			detail: `relay answered an unexpected HTTP ${status} - treating it as a protocol change`,
		};
	}
	if (status !== null && status >= 500) {
		return {
			...base,
			kind: `http_${status}`,
			askStatus: true,
			detail: `relay error (HTTP ${status})`,
		};
	}
	if (status !== null) {
		// 1xx/2xx/3xx without an upgrade: nothing we know how to read.
		return {
			...base,
			kind: `http_${status}`,
			gate: "refusal",
			definitive: true,
			detail: `relay answered HTTP ${status} instead of upgrading - treating it as a protocol change`,
		};
	}
	// The relay accepted the upgrade and then closed (or went silent) before a
	// single Rust+ response: a failed dial, not a connection (RustPlusBot only
	// counts a relay socket as up once it has answered). Normal backoff, no
	// gate count, and a long run of them asks BattleMetrics like any outage.
	if (code === "RELAY_CLOSED_EARLY") {
		return {
			...base,
			kind: "closed_early",
			askStatus: true,
			detail: "relay accepted the socket, then closed it before any Rust+ response",
		};
	}
	if (code === "RELAY_SILENT") {
		return {
			...base,
			kind: "silent",
			askStatus: true,
			detail: "relay socket opened but no Rust+ response ever arrived",
		};
	}
	if (PROTOCOL_MESSAGES.some((m) => message.includes(m))) {
		return {
			...base,
			kind: "protocol",
			gate: "refusal",
			definitive: true,
			detail: `relay handshake rejected by ws (${message}) - treating it as a protocol change`,
		};
	}
	return {
		...base,
		kind: "network",
		askStatus: true,
		detail: `relay unreachable (${code || message || "network error"})`,
	};
}

// The direct (legacy) route, classified for the two rules that care: a closed
// direct port answers the upgrade with a reset (`socket hang up` /
// ECONNRESET), which three times in a row means the server took the
// relay-only hotfix; a refused or timed-out TCP dial is an ordinary outage
// that keeps the normal backoff and asks BattleMetrics.
function classifyDirectFailure(err) {
	const code = err && err.code ? String(err.code) : null;
	const message = String((err && err.message) || err || "");
	const status = upgradeStatus(err);
	if (message.includes("socket hang up") || code === "ECONNRESET") {
		return {
			kind: "hangup",
			status: null,
			askStatus: false,
			definitive: false,
			detail: `direct port closed the upgrade (${code || message})`,
		};
	}
	if (
		code === "ECONNREFUSED" ||
		code === "ETIMEDOUT" ||
		code === "EHOSTUNREACH" ||
		code === "ENETUNREACH" ||
		/timed out/i.test(message)
	) {
		return {
			kind: "unreachable",
			status: null,
			askStatus: true,
			definitive: false,
			detail: `game server unreachable (${code || message})`,
		};
	}
	if (status !== null) {
		return {
			kind: `http_${status}`,
			status,
			askStatus: false,
			definitive: false,
			detail: `game server answered HTTP ${status} to the upgrade`,
		};
	}
	return {
		kind: NETWORK_CODES.has(code) ? "network" : "other",
		status: null,
		askStatus: NETWORK_CODES.has(code),
		definitive: false,
		detail: `direct dial failed (${code || message || "socket error"})`,
	};
}

// The key everything per-GAME-SERVER is filed under: the shared MapFeed, the
// /stats `server` column, the admin rollup. Relay bots are keyed by relay id
// (they may have no ip at all); legacy bots keep the old `ip:port` so nothing
// already keyed that way changes.
function serverKeyOf(bot) {
	if (bot && bot.serverId) return `relay:${bot.serverId}`;
	return `${bot && bot.server}:${bot && bot.port}`;
}

module.exports = {
	RELAY_HOST,
	RELAY_AUTH_PROTOCOL,
	TOKEN_MIN_REMAINING_MS,
	RELAY_429_BACKOFF_MS,
	relayUrl,
	base64urlNoPad,
	authSubprotocols,
	decodeAuthToken,
	tokenRemainingMs,
	tokenUsable,
	upgradeStatus,
	classifyRelayFailure,
	classifyDirectFailure,
	serverKeyOf,
};
