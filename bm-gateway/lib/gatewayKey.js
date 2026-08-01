// Shared secret every caller of this gateway presents, exactly the shape
// node-bot's BOT_CONTROL_KEY already uses for its control surface.
//
// Why: the gateway holds the BattleMetrics token, spends a budget shared by
// every tenant, and its /stats endpoint is the whole ledger — recent upstream
// calls, error details, breaker state. It took no credential at all. The port is
// not published, but the project's own threat model (util/controlKey.js, and the
// reason BOT_CONTROL_KEY exists) says inside the compose network is not a
// security boundary: anything with a foothold in any container could drain the
// budget until the breaker tripped and read the ledger on the way.
//
// Deliberately no default. "Unset" must not quietly mean "open to whatever can
// reach the port", which is exactly the state this replaces.

const crypto = require("crypto");

const HEADER = "x-gateway-key";
const MIN_LENGTH = 16;

function requireGatewayKey(env = process.env) {
	const key = env.BM_GATEWAY_KEY;
	if (!key || key.trim().length < MIN_LENGTH) {
		throw new Error(
			`BM_GATEWAY_KEY is unset or shorter than ${MIN_LENGTH} characters. bm-gateway holds ` +
				"the BattleMetrics token and a budget shared by every tenant, and refuses to listen " +
				"without it. Generate one with `openssl rand -base64 32` and set the SAME value on " +
				"the bmgateway, app and backend services.",
		);
	}
	return key;
}

// Constant-time compare so a caller cannot recover the key one byte at a time
// by timing the reply.
function matches(provided, expected) {
	if (typeof provided !== "string" || provided.length === 0) return false;
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

module.exports = { requireGatewayKey, matches, HEADER, MIN_LENGTH };
