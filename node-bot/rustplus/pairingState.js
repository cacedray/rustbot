// Pure "this game server refuses our Rust+ pairing" state machine
// (pairingState.test.js). RustPlusBot owns every side effect.
//
// WHY THIS EXISTS. Rust+ has NO login step. The websocket handshake carries no
// credentials at all, so 'connected' fires perfectly happily for a bot whose
// pairing died months ago: every AppRequest carries the playerId + playerToken
// and the server judges each request on its own. A revoked pairing therefore
// looks EXACTLY like a healthy bot from the outside - wsConnected true, the
// heartbeat reading "connected=3 down=0" - while every single call comes back
// {error:"not_found"}.
//
// Found live 2026-07-30 on [US East] Facepunch Premium 4. The bot had been
// "running" for hours; the dashboard said "the game server is not answering
// this bot"; the server was in fact answering within 200ms, with a refusal.
// Nothing in the codebase read response.error, so an explicit and PERMANENT
// rejection was retried forever on the schedule written for "hasn't answered
// yet" - 21 getInfo, 159 getTeamInfo, 154 getMapMarkers and 16 getMap (80
// tokens) in the first four minutes, ~106 Rust+ tokens/min, indefinitely, for a
// bot that could never work. Verified against a control on the same box and the
// same Steam account: the neighbouring server answered the same getInfo in full.
//
// The getInfo response is the closest thing Rust+ has to a login result: it
// needs no team, no entity, no map and no permissions, so a rejection of it can
// only mean the pairing itself. That is why this classifies THAT response and
// nothing else - `not_found` from getEntityInfo means a destroyed device, which
// is an entirely different (and already handled) story.

// Error strings that mean "this server does not accept this pairing". Each maps
// to what a USER should read, because this is the one bot failure they can
// actually fix, and only by re-pairing.
const REJECTIONS = Object.freeze({
	not_found:
		"The game server has no record of this bot's Rust+ pairing, so it refuses every request.",
	banned:
		"The Steam account this bot is paired through is banned from this game server.",
});

// Two consecutive rejections latch it rather than one. A lone rejection during
// a server restart or an id reshuffle should not shut a working bot down; the
// probe that follows costs one token. Same reasoning as chatMute.js.
const PAIRING_FAIL_STREAK = 2;

// Recovery is symmetric: two consecutive OK answers, not one. Observed live
// (Rustopia US Large, 2026-08-01..14): a server whose registry dropped the
// pairing still answered the occasional real getInfo between not_found
// refusals and ~95s socket kills. A single flip-flop answer un-latched the
// bot, full polling resumed against refusals, and the cycle wrote 2500+
// offline/online chat rows in two weeks. One good answer starts the streak;
// only a server that answers twice in a row is believed.
const PAIRING_RECOVER_STREAK = 2;

const EMPTY = Object.freeze({
	broken: false,
	rejects: 0,
	oks: 0,
	since: 0,
	error: null,
});

function initPairing() {
	return { ...EMPTY };
}

// A raw AppResponse (message.response) -> { verdict, error }.
//   "ok"        - the server answered with real info; the pairing is good
//   "rejected"  - the server explicitly refused this pairing
//   "transient" - no answer, or an error that says nothing about the pairing
//                 (a timeout, a rate limit, a shape we don't recognise)
// A transient MUST NOT clear a pending rejection streak and MUST NOT start one,
// hence three verdicts rather than a boolean.
function classifyInfoResponse(response) {
	if (response && response.info) return { verdict: "ok", error: null };
	const error = response && response.error && response.error.error;
	if (error && Object.prototype.hasOwnProperty.call(REJECTIONS, error)) {
		return { verdict: "rejected", error };
	}
	return { verdict: "transient", error: error || null };
}

// stepPairing(state, verdict, now, error) -> { next, event: null|"broken"|"recovered" }
// `verdict` is "ok" or "rejected"; callers drop transients before they get here.
// `error` is the rejection string, carried into the latched state so the UI and
// the logs can name what the server actually said.
function stepPairing(state, verdict, now, error = null) {
	const prev = state || EMPTY;
	if (verdict !== "rejected") {
		if (!prev.broken) {
			return { next: { ...EMPTY }, event: null };
		}
		// Latched: build the recovery streak instead of clearing on sight.
		const oks = (prev.oks || 0) + 1;
		if (oks >= PAIRING_RECOVER_STREAK) {
			return { next: { ...EMPTY }, event: "recovered" };
		}
		return { next: { ...prev, oks }, event: null };
	}
	const rejects = prev.rejects + 1;
	if (prev.broken) {
		// Already latched: keep the original `since` so the UI can say how long,
		// but track the freshest error - a server can go not_found -> banned.
		// A rejection also resets any recovery streak in progress.
		return {
			next: {
				broken: true,
				rejects,
				oks: 0,
				since: prev.since,
				error: error || prev.error,
			},
			event: null,
		};
	}
	const broken = rejects >= PAIRING_FAIL_STREAK;
	return {
		next: {
			broken,
			rejects,
			oks: 0,
			since: broken ? now : 0,
			error: error || null,
		},
		event: broken ? "broken" : null,
	};
}

// The user-facing sentence for a latched state. Falls back to a generic line
// for an error we latched on but have no copy for (shouldn't happen - the
// allowlist above is what latches - but never render "undefined" at a user).
function describePairing(state) {
	if (!state || !state.broken) return null;
	return (
		REJECTIONS[state.error] ||
		"The game server refuses this bot's Rust+ pairing."
	);
}

module.exports = {
	REJECTIONS,
	PAIRING_FAIL_STREAK,
	PAIRING_RECOVER_STREAK,
	initPairing,
	classifyInfoResponse,
	stepPairing,
	describePairing,
};
