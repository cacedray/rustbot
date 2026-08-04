// Live status panel for Discord (pinned, self-editing embed).
//
// Pure builder so the embed/formatting is unit-testable; the actual gathering
// (getInfo/getTime/getTeamInfo) lives in RustPlusBot and the post/pin/edit in DiscordBot.
// The footer carries FOOTER_TAG so DiscordBot can find & reuse the existing pinned panel
// across restarts instead of posting a new one each time.

const { MARKERS_SHELVED } = require("./shelvedCommands.js");

const FOOTER_TAG = "rustplus-live-status";

function minsAgo(ts, now) {
	return Math.max(0, Math.floor((now - ts) / 60000));
}

// Rust time-of-day float (0..24) -> "HH:MM". Robust to rounding and out-of-range.
function formatRustTime(t) {
	const n = Number(t);
	if (t == null || Number.isNaN(n)) return "unknown";
	let total = Math.round(n * 60); // minutes since midnight
	total = ((total % 1440) + 1440) % 1440;
	const hh = String(Math.floor(total / 60)).padStart(2, "0");
	const mm = String(total % 60).padStart(2, "0");
	return `${hh}:${mm}`;
}

// One "Heli: …" style line. `ev` is { activeGrid, leftAt, spawnedAt } for monuments that
// have a live marker, or { calledAt } for oil-rig calls. Falls back to "not seen".
function eventLine(label, ev, now) {
	if (ev) {
		if (ev.activeGrid) return `${label}: in ${ev.activeGrid}`;
		if (ev.leftAt) return `${label}: left ${minsAgo(ev.leftAt, now)}m ago`;
		if (ev.spawnedAt) return `${label}: ${minsAgo(ev.spawnedAt, now)}m ago`;
		if (ev.calledAt) return `${label}: ${minsAgo(ev.calledAt, now)}m ago`;
	}
	return `${label}: not seen`;
}

// Build the Discord embed (plain APIEmbed object) from already-gathered data.
//   { serverName, players, maxPlayers, queued, timeText, onlineNames[], events{} }
function buildStatusEmbed(data, now = Date.now()) {
	const {
		serverName,
		players,
		maxPlayers,
		queued,
		timeText,
		onlineNames = [],
		events = {},
	} = data || {};

	const popText =
		players == null || maxPlayers == null
			? "unknown"
			: `${players} / ${maxPlayers}` + (queued ? ` (+${queued} queued)` : "");

	const onlineText = onlineNames.length ? onlineNames.join(", ") : "nobody online";

	const eventsText = [
		eventLine("Heli", events.heli, now),
		eventLine("Cargo", events.cargo, now),
		eventLine("Large Oil", events.large, now),
		eventLine("Small Oil", events.small, now),
	].join("\n");

	// This panel re-edits itself every 60s in a pinned message. With Rust+ no
	// longer sending event markers, every one of those four lines would read
	// "not seen" forever — a permanently dead block that makes the whole panel
	// look stale. Dropped while shelved, not deleted: eventLine and eventsText
	// above still work, and the field comes back with the markers.
	const fields = [
		{ name: "Population", value: popText, inline: true },
		{ name: "Time", value: timeText || "unknown", inline: true },
		{
			name: `Teammates online (${onlineNames.length})`,
			value: onlineText,
			inline: false,
		},
	];
	if (!MARKERS_SHELVED) {
		fields.push({ name: "Recent events", value: eventsText, inline: false });
	}

	return {
		title: `📊 ${serverName || "Rust server"}`,
		color: 0xcd412b,
		fields,
		footer: { text: FOOTER_TAG },
		timestamp: new Date(now).toISOString(),
	};
}

module.exports = { buildStatusEmbed, formatRustTime, eventLine, FOOTER_TAG };
