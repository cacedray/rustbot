// Refusal marks for Rust+ account tokens: "the relay (or push/register)
// refused THIS token", keyed by (steamId, iss) so that no bot ever dials a
// token that has been refused, whichever bot it was refused for.
//
// Tokens themselves are PER BOT (RustPlusBot.authToken, set only through
// setAuthToken): the backend decides which token each bot may use — the bot
// owner's own, device-matched one — and delivers it on /bots/start or with an
// explicit list of bot ids on POST /user/authToken. There used to be a
// steamId-keyed registry here that every bot on an account dialled from; that
// let a bot owned by one user dial with another user's token for the same
// Steam account, and one bot's `authToken: null` wipe the token of every bot
// on the account. It is gone; only the marks stay account-wide, because a
// refused token is refused for everyone.
//
// No token is ever stored here. A token without an iss claim is keyed by a
// short hash of it instead.

const crypto = require("crypto");
const { decodeAuthToken } = require("./relayRoute.js");

// Marks are pruned a day after their token's own expiry: past that no bot
// could dial with it anyway (the 10-minute floor), so the mark protects nothing.
const PRUNE_AFTER_EXPIRY_MS = 24 * 60 * 60 * 1000;

function refusalKey(claims, token) {
	if (!claims) return null;
	if (claims.iss != null) return `${claims.steamId}:${claims.iss}`;
	if (!token) return null;
	const hash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 16);
	return `${claims.steamId}:h${hash}`;
}

class TokenRefusals {
	constructor({ now = Date.now } = {}) {
		this.now = now;
		this.marks = new Map(); // key -> {steamId, iss, exp, status, at}
	}

	// The token was refused (status: 401/403). Returns true when marked.
	mark(token, status) {
		const claims = decodeAuthToken(token);
		const key = refusalKey(claims, token);
		if (!key) return false;
		this.prune();
		this.marks.set(key, {
			steamId: claims.steamId,
			iss: claims.iss,
			exp: claims.exp,
			status: Number(status) || null,
			at: this.now(),
		});
		return true;
	}

	// The mark for this token, or null.
	get(token) {
		const key = refusalKey(decodeAuthToken(token), token);
		return key ? this.marks.get(key) || null : null;
	}

	// Undo the mark for (steamId, iss): the refusal turned out to be ours (the
	// relay gate tripped around it). Returns true when one was cleared.
	clear(steamId, iss) {
		if (steamId == null || iss == null) return false;
		return this.marks.delete(`${steamId}:${Number(iss)}`);
	}

	prune() {
		const now = this.now();
		for (const [key, m] of this.marks) {
			if (Number.isFinite(m.exp) && m.exp * 1000 + PRUNE_AFTER_EXPIRY_MS < now) {
				this.marks.delete(key);
			}
		}
	}

	// For /stats: claims only.
	snapshot() {
		this.prune();
		return [...this.marks.values()].map((m) => ({ ...m }));
	}
}

module.exports = { TokenRefusals, refusalKey };
