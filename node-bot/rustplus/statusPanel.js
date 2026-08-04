// Live status panel for Discord (pinned, self-editing embed).
//
// Pure builder so the embed/formatting is unit-testable; the actual gathering
// (getInfo/getTime/getTeamInfo) lives in RustPlusBot and the post/pin/edit in DiscordBot.
// The footer carries FOOTER_TAG so DiscordBot can find & reuse the existing pinned panel
// across restarts instead of posting a new one each time.

const FOOTER_TAG = "rustplus-live-status";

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

// Build the Discord embed (plain APIEmbed object) from already-gathered data.
//   { serverName, players, maxPlayers, queued, timeText, onlineNames[] }
function buildStatusEmbed(data, now = Date.now()) {
	const {
		serverName,
		players,
		maxPlayers,
		queued,
		timeText,
		onlineNames = [],
	} = data || {};

	const popText =
		players == null || maxPlayers == null
			? "unknown"
			: `${players} / ${maxPlayers}` + (queued ? ` (+${queued} queued)` : "");

	const onlineText = onlineNames.length ? onlineNames.join(", ") : "nobody online";

	// There is no "Recent events" field. Rust+ stopped sending heli/cargo/oil map
	// markers in 2026-08 (rust_reboot/main #159958), so every line in it read
	// "not seen" forever — a permanently dead block in a message that re-edits
	// itself every 60s, which made the whole panel look stale.
	const fields = [
		{ name: "Population", value: popText, inline: true },
		{ name: "Time", value: timeText || "unknown", inline: true },
		{
			name: `Teammates online (${onlineNames.length})`,
			value: onlineText,
			inline: false,
		},
	];

	return {
		title: `📊 ${serverName || "Rust server"}`,
		color: 0xcd412b,
		fields,
		footer: { text: FOOTER_TAG },
		timestamp: new Date(now).toISOString(),
	};
}

module.exports = { buildStatusEmbed, formatRustTime, FOOTER_TAG };
