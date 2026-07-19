// !teamtimes: teammate online/offline + AFK announcements for TEAM CHAT,
// computed from the same team-info poll the death checker rides. Pure state
// machine (injectable now, no I/O) so every transition is testable.
//
// Contract with the caller (RustPlusBot.trackTeamTimes):
// - The machine runs on EVERY poll, enabled or not, so the state is always
//   warm — toggling !teamtimes on can immediately say "AFK for 32m" instead
//   of starting a fresh 5-minute clock.
// - `enabled` gates event EMISSION (and the afkAnnounced latch, so nothing
//   is marked "already announced" while nobody could hear it).
//
// Rules:
// - First sight of a member (startup baseline or new teammate): adopt
//   silently — announcements are for observed TRANSITIONS only.
// - online/offline flips announce; the offline line carries the session
//   length measured from the observed login (or from when we started
//   watching — "was online for" is a floor, never an overclaim).
// - AFK = an ONLINE, ALIVE member whose position hasn't moved more than
//   MOVE_EPSILON for AFK_AFTER_MS. Announced once per idle spell; the
//   "back" line reports the whole spell (last movement -> now). Dead
//   players are never AFK — the team can see they're dead, and a corpse
//   not moving carries no signal.

const AFK_AFTER_MS = 5 * 60 * 1000;
// World units (~1m). Below this is server jitter, not a player moving.
const MOVE_EPSILON = 1;

// One poll pass. prevState: Map from stepTeamTimes (or null = baseline).
// -> { events: [{kind: "online"|"offline"|"afk"|"back", name, ...}], nextState }
function stepTeamTimes(prevState, members, now, enabled) {
	const events = [];
	const nextState = new Map();
	for (const m of members || []) {
		const id = String(m.steamId);
		const prev = prevState ? prevState.get(id) : null;
		if (!prev) {
			nextState.set(id, {
				name: m.name,
				isOnline: !!m.isOnline,
				onlineSince: m.isOnline ? now : null,
				x: m.x,
				y: m.y,
				lastMovedAt: now,
				afkAnnounced: false,
			});
			continue;
		}

		const st = { ...prev, name: m.name, isOnline: !!m.isOnline, x: m.x, y: m.y };
		if (m.isOnline && !prev.isOnline) {
			st.onlineSince = now;
			st.lastMovedAt = now;
			st.afkAnnounced = false;
			if (enabled) events.push({ kind: "online", name: m.name });
		} else if (!m.isOnline && prev.isOnline) {
			if (enabled) {
				events.push({
					kind: "offline",
					name: m.name,
					onlineMs: now - (prev.onlineSince != null ? prev.onlineSince : now),
				});
			}
			st.onlineSince = null;
			st.lastMovedAt = now;
			st.afkAnnounced = false;
		} else if (m.isOnline && m.isAlive) {
			const moved =
				Math.hypot((m.x || 0) - (prev.x || 0), (m.y || 0) - (prev.y || 0)) >
				MOVE_EPSILON;
			if (moved) {
				if (prev.afkAnnounced && enabled) {
					events.push({
						kind: "back",
						name: m.name,
						afkMs: now - prev.lastMovedAt,
					});
				}
				st.lastMovedAt = now;
				st.afkAnnounced = false;
			} else if (
				enabled &&
				!prev.afkAnnounced &&
				now - prev.lastMovedAt >= AFK_AFTER_MS
			) {
				st.afkAnnounced = true;
				events.push({ kind: "afk", name: m.name, afkMs: now - prev.lastMovedAt });
			}
		}
		nextState.set(id, st);
	}
	// Members no longer in the team simply drop out of nextState.
	return { events, nextState };
}

// "2h10m" / "35m" / "under a minute" — team chat is ASCII-only, keep it plain.
function fmtDur(ms) {
	const mins = Math.floor(ms / 60000);
	if (mins < 1) return "under a minute";
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m`;
}

function renderTeamTimesEvent(ev) {
	if (ev.kind === "online") return `${ev.name} is now online`;
	if (ev.kind === "offline")
		return `${ev.name} is now offline (was online for ${fmtDur(ev.onlineMs)})`;
	if (ev.kind === "afk") return `${ev.name} has been AFK for ${fmtDur(ev.afkMs)}`;
	if (ev.kind === "back") return `${ev.name} is back after ${fmtDur(ev.afkMs)} AFK`;
	return null;
}

module.exports = {
	stepTeamTimes,
	renderTeamTimesEvent,
	fmtDur,
	AFK_AFTER_MS,
	MOVE_EPSILON,
};
