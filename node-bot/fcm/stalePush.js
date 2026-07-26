// Every MCS login wipes the persistent-id list (startListener passes none), so
// Google replays whatever pushes it buffered while we were gone — after every
// node restart/redeploy the listener's first delivery is usually the LAST push
// from before the restart, re-delivered. Replaying a pairing that was already
// !add'ed re-arms it, and replaying an alarm re-announces a raid that's long
// over. The stanza's own send timestamp is the discriminator: a genuine push
// arrives seconds after it was sent, a replay arrives with its full age.
//
// The windows are asymmetric on purpose:
//   * a pairing stays useful as long as the id-less !add would accept it
//     (10 min — same window, one story: "pair, then name it within 10 min");
//   * a raid alert is news for a couple of minutes at most — anything older
//     re-announces a raid the team already lived through.
const PAIRING_STALE_MS = 10 * 60 * 1000;
const ALARM_STALE_MS = 2 * 60 * 1000;

// `sent` is DataMessageStanza field 18, decoded by push-receiver with
// {longs: String} — a decimal string. Milliseconds since epoch in practice;
// the proto comment claims seconds, so normalize either. Absent/zero -> null
// (the caller fails OPEN: an undatable push is treated as fresh, because
// silently dropping real pairings would be worse than an occasional replay).
function pushSentAtMs(sent) {
	const n = Number(sent);
	if (!Number.isFinite(n) || n <= 0) return null;
	return n < 1e12 ? n * 1000 : n;
}

// -> { ageMs: number|null, pairingStale: bool, alarmStale: bool }
function classifyPushAge(sent, now = Date.now()) {
	const sentAt = pushSentAtMs(sent);
	if (sentAt == null) {
		return { ageMs: null, pairingStale: false, alarmStale: false };
	}
	const ageMs = Math.max(0, now - sentAt);
	return {
		ageMs,
		pairingStale: ageMs > PAIRING_STALE_MS,
		alarmStale: ageMs > ALARM_STALE_MS,
	};
}

module.exports = {
	pushSentAtMs,
	classifyPushAge,
	PAIRING_STALE_MS,
	ALARM_STALE_MS,
};
