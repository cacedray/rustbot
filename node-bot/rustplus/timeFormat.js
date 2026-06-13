// Pure, dependency-free duration/wipe formatting for the !wipe command, so the
// logic is unit-testable (see timeFormat.test.js). BattleMetrics server details
// expose rust_last_wipe and (sometimes) rust_next_wipe as ISO timestamps.

// ms -> compact human duration: "3d 4h", "5h 12m", "8m", "0m". Days+hours when
// >= a day; hours+minutes otherwise.
function formatDuration(ms) {
	const totalSec = Math.floor(Math.abs(Number(ms)) / 1000);
	const days = Math.floor(totalSec / 86400);
	const hours = Math.floor((totalSec % 86400) / 3600);
	const minutes = Math.floor((totalSec % 3600) / 60);
	const parts = [];
	if (days) parts.push(days + "d");
	if (days || hours) parts.push(hours + "h");
	if (!days) parts.push(minutes + "m");
	return parts.join(" ");
}

// Build the team-chat line for !wipe from the two ISO timestamps (either may be
// missing). `now` is injectable for testing.
function wipeMessage(lastWipeISO, nextWipeISO, now = Date.now()) {
	const parts = [];
	if (lastWipeISO) {
		const t = new Date(lastWipeISO).getTime();
		if (!Number.isNaN(t)) parts.push("Last wipe " + formatDuration(now - t) + " ago");
	}
	if (nextWipeISO) {
		const t = new Date(nextWipeISO).getTime();
		if (!Number.isNaN(t) && t > now) parts.push("next in " + formatDuration(t - now));
	}
	if (parts.length === 0) return "Wipe info not available for this server.";
	return parts.join(" | ");
}

module.exports = { formatDuration, wipeMessage };
