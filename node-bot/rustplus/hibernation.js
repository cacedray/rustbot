// Pure hibernation state machine (unit-tested in hibernation.test.js).
//
// A bot whose whole team stopped playing keeps costing API budget forever: the
// shared marker poll (1.5s), its own team poll (1.5s) and the BattleMetrics
// roster poll (2min) all run for a server nobody will look at again until —
// at best — next wipe. Hibernation is the cleanup: once NO teammate has been
// online for 24h the bot "sleeps" (marker feed released, BM polling paused,
// team poll down to once a minute), and the 1-minute team poll doubles as the
// wake sensor — the first teammate seen online again wakes everything up.
//
// This module owns only the decision; RustPlusBot owns the side effects.
// State shape: { lastTeamOnlineAt: ms|null, hibernating: bool }.
// lastTeamOnlineAt is persisted on the backend bot doc (throttled) so a
// node-bot redeploy doesn't restart the 24h clock on a long-dead server.

const HIBERNATE_AFTER_MS = 24 * 60 * 60 * 1000;

// Initial state from the persisted stamp (null/0/undefined = unknown). A stamp
// already older than the threshold starts the bot hibernated — silently: the
// "going to sleep" announcement belongs to the moment the threshold was
// crossed, not to every restart after it.
function initHibernation(stamp, now) {
	const last = typeof stamp === "number" && stamp > 0 ? stamp : null;
	return {
		lastTeamOnlineAt: last,
		hibernating: last !== null && now - last >= HIBERNATE_AFTER_MS,
	};
}

// One team-poll observation. Returns { next, event } with event one of
// null | "sleep" | "wake" — each transition fires exactly once. With no stamp
// yet (fresh bot doc), the first all-offline observation starts the clock at
// `now` rather than sleeping immediately on day one.
function stepHibernation(state, anyTeammateOnline, now) {
	if (anyTeammateOnline) {
		return {
			next: { lastTeamOnlineAt: now, hibernating: false },
			event: state.hibernating ? "wake" : null,
		};
	}
	const last = state.lastTeamOnlineAt == null ? now : state.lastTeamOnlineAt;
	const due = now - last >= HIBERNATE_AFTER_MS;
	return {
		next: { lastTeamOnlineAt: last, hibernating: state.hibernating || due },
		event: !state.hibernating && due ? "sleep" : null,
	};
}

module.exports = { HIBERNATE_AFTER_MS, initHibernation, stepHibernation };
