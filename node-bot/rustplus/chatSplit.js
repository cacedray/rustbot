// Rust team chat truncates anything past 128 characters (verified live 2026-07-04:
// the server responds "ok" but broadcasts only the first 128). Long lines lose
// their tail silently — e.g. !track's ambiguous-candidates list. Split outgoing
// text into <=limit chunks at word boundaries instead, capped so a runaway line
// can't flood the chat; a dropped remainder is marked with "...".

const CHAT_LIMIT = 128;
const MAX_CHUNKS = 3;

function splitForChat(text, limit = CHAT_LIMIT, maxChunks = MAX_CHUNKS) {
	if (text.length <= limit) return [text];
	const chunks = [];
	let rest = text;
	while (rest.length > 0 && chunks.length < maxChunks) {
		if (rest.length <= limit) {
			chunks.push(rest);
			rest = "";
			break;
		}
		// Break at the last space inside the limit; hard-split a spaceless run.
		let cut = rest.lastIndexOf(" ", limit);
		if (cut <= 0) cut = limit;
		chunks.push(rest.slice(0, cut));
		rest = rest.slice(cut).trimStart();
	}
	if (rest.length > 0) {
		// Out of chunk budget — mark the last chunk as truncated.
		const last = chunks[chunks.length - 1];
		chunks[chunks.length - 1] =
			(last.length + 3 > limit ? last.slice(0, limit - 3).trimEnd() : last) + "...";
	}
	return chunks;
}

module.exports = { splitForChat, CHAT_LIMIT };
