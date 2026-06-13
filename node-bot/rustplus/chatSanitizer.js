// Rust servers (and community anti-spam/anti-Unicode chat filters) reject team
// messages containing non-ASCII characters with {error:"message_not_sent"} — the
// whole line is dropped. Fold to plain ASCII so every send goes through: map the
// common typographic Unicode to ASCII, strip accents, and replace any remaining
// non-printable-ASCII (CJK names, emoji, RTL marks) with "?".
//
// Pure + dependency-free so it's unit-testable (see chatSanitizer.test.js). Applied
// centrally in RustPlusBot.sendTeamMessage so it covers events, command replies,
// the tracker, and the Discord relay.
function sanitizeForChat(message) {
	let text = String(message ?? "");
	text = text
		.replace(/[—–]/g, "-")
		.replace(/[“”„]/g, '"')
		.replace(/[‘’]/g, "'")
		.replace(/…/g, "...")
		.replace(/[\r\n\t]+/g, " ");
	// Decompose accented letters (é -> e) then drop the combining marks.
	text = text.normalize("NFKD").replace(/[̀-ͯ]/g, "");
	// Anything still outside printable ASCII -> "?".
	return text.replace(/[^\x20-\x7E]+/g, "?");
}

module.exports = { sanitizeForChat };
