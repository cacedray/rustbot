const crypto = require("crypto");

// Shared secret the java-backend presents on every control call — same shape as
// the BM_RELAY_KEY contract between bm-gateway and the relay.
//
// Why this exists: the REST API (2266) and status websocket (7090) took no
// credential at all. They are not published to the host, but "inside the compose
// network" is not a security boundary — anything that gets a foothold in ANY
// container on it could start/stop any tenant's bot, read every live dashboard,
// toggle smart devices, and inject chat into any team under any sender name.
// There is no tenant identity in that API; botId is the only capability.
//
// Deliberately no default. "Unset" must not quietly mean "open to whatever can
// reach the port", which is exactly the state this replaces.

const HEADER = "x-bot-key";
const MIN_LENGTH = 16;

function requireControlKey() {
	const key = process.env.BOT_CONTROL_KEY;
	if (!key || key.trim().length < MIN_LENGTH) {
		throw new Error(
			`BOT_CONTROL_KEY is unset or shorter than ${MIN_LENGTH} characters. The node-bot ` +
				"control surface (start/stop bots, team chat, smart devices) refuses to listen " +
				"without it. Generate one with `openssl rand -base64 32` and set the SAME value " +
				"on both the app and backend services.",
		);
	}
	return key;
}

// Constant-time compare so a caller can't recover the key one byte at a time by
// timing the reply.
function matches(provided, expected) {
	if (typeof provided !== "string" || provided.length === 0) return false;
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

module.exports = { requireControlKey, matches, HEADER, MIN_LENGTH };
