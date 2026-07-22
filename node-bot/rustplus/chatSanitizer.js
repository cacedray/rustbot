// Rust servers (and community anti-spam/anti-Unicode chat filters) reject team
// messages containing non-ASCII characters with {error:"message_not_sent"} — the
// whole line is dropped. Fold to plain ASCII so every send goes through: map the
// common typographic Unicode to ASCII, strip accents, and replace any remaining
// non-printable-ASCII (CJK names, emoji, RTL marks) with "?".
//
// Pure + dependency-free so it's unit-testable (see chatSanitizer.test.js). Applied
// centrally in RustPlusBot.sendTeamMessage so it covers events, command replies,
// the tracker, and the Discord relay.
// Rust chat renders through TextMeshPro, which treats <...> as a rich-text tag:
// "Save it: !add <name>" arrives in game as "Save it: !add" with the placeholder
// swallowed, because <name> is read as an opening tag waiting for a </name>.
// Every usage/syntax hint the bot sends is written with placeholders, so this
// re-brackets them instead of leaving the reader a truncated command. Applied
// centrally (see below) so a hint added later can't reintroduce the bug — the
// literals in RustPlusBot/PlayerTracker already use [name].
// Discord is unaffected: it renders <...> fine and never goes through here.
// Tag-SHAPED only: the content has to start like a tag name (letter, or the
// @/#/ that mentions and closing tags start with). Without that anchor a
// relayed "5 < 7 and 9 > 2" reads as one big tag and comes out "5 [ 7 and 9 ] 2".
function untagPlaceholders(text) {
	return text.replace(/<([A-Za-z@#/][^<>\n]{0,38})>/g, "[$1]");
}

function sanitizeForChat(message) {
	let text = untagPlaceholders(String(message ?? ""));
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

module.exports = { sanitizeForChat, untagPlaceholders };
