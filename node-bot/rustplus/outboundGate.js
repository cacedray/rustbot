// Duplicate-send gate for outgoing team chat (unit-tested in outboundGate.test.js).
//
// Rust servers silently drop a team message identical to one sent moments before
// (anti-spam) — the send "succeeds" but never broadcasts, which looks like the
// server refusing messages. Anything that would be dropped server-side anyway is
// suppressed locally instead, so the Discord mirror and the game stay consistent
// and the log says why a line didn't go out.

// True if `text` may be sent now; records the send time. `sent` is a Map
// (text -> last-send ms) owned by the caller; pruned here so it stays bounded.
function shouldSend(sent, text, now, windowMs) {
	const last = sent.get(text);
	if (last !== undefined && now - last < windowMs) return false;
	sent.set(text, now);
	if (sent.size > 200) {
		for (const [t, ts] of sent) {
			if (now - ts >= windowMs) sent.delete(t);
		}
	}
	return true;
}

module.exports = { shouldSend };
