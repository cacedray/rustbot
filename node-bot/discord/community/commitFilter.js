"use strict";

// Pure half of the Facepunch commit watcher (commitWatcher.js is the polling,
// Discord-posting half). Everything here is a plain function over plain data so the
// filtering and batching can be tested without a gateway or a network call.

// Words that make a commit worth pinging for. Matched case-insensitively as plain
// substrings against the message AND the branch name, because a lot of Rust+ work
// lands as "Merge from <branch>" where the branch is the only clue.
//
// Deliberately tight. "app", "pairing" and "camera" on their own are NOT here: Rust
// has a player camera, an admin app and item pairing, and a ping that fires on
// ordinary gameplay commits is a ping that gets muted.
const RUSTPLUS_KEYWORDS = [
	"rustplus",
	"rust+",
	"companion",
	"camerarenderer",
	"smartalarm",
	"smart alarm",
	"cameraray",
	"appcamera",
];

// Discord's hard limit is 2000; leave room for the ping prefix and a footer.
const MAX_MESSAGE_CHARS = 1900;

/** Lowercased haystack for one commit: the message plus its branch. */
function commitText(commit) {
	const message = typeof commit?.message === "string" ? commit.message : "";
	const branch = typeof commit?.branch === "string" ? commit.branch : "";
	return `${message} ${branch}`.toLowerCase();
}

/**
 * Does this commit look like Rust+ / companion-server work?
 *
 * `keywords` falls back to the default whenever it is not an array rather than
 * relying on the parameter default, because the obvious way to call this is
 * `commits.filter(isRustPlusRelated)` — and filter passes (item, INDEX, array), so
 * a plain default would receive the index and throw on `.some`.
 */
function isRustPlusRelated(commit, keywords) {
	const words = Array.isArray(keywords) ? keywords : RUSTPLUS_KEYWORDS;
	const text = commitText(commit);
	if (!text.trim()) return false;
	return words.some((word) => text.includes(word));
}

/** Changeset as a number, or null when the field is missing or junk. */
function changesetOf(commit) {
	const raw = commit?.changeset;
	const n = typeof raw === "number" ? raw : parseInt(raw, 10);
	return Number.isFinite(n) ? n : null;
}

/**
 * The commits we have not posted yet, oldest first.
 *
 * The API answers newest-first; posting in that order would read backwards in the
 * channel. A null watermark means "first run" and yields nothing — see
 * commitWatcher: a fresh channel must not be flooded with a whole page of history.
 */
function newCommitsSince(results, watermark) {
	if (!Array.isArray(results)) return [];
	const withNumbers = results
		.map((commit) => ({ commit, changeset: changesetOf(commit) }))
		.filter((entry) => entry.changeset !== null);
	if (!Number.isFinite(watermark)) return [];
	return withNumbers
		.filter((entry) => entry.changeset > watermark)
		.sort((a, b) => a.changeset - b.changeset)
		.map((entry) => entry.commit);
}

/** Highest changeset in a page, or null if there isn't one. */
function highestChangeset(results) {
	if (!Array.isArray(results)) return null;
	const numbers = results.map(changesetOf).filter((n) => n !== null);
	return numbers.length ? Math.max(...numbers) : null;
}

/**
 * Highest `#<number>` mentioned in a batch of previously posted message texts.
 *
 * The channel's own history IS the watermark store — the same approach the release
 * announcements and beta cards take. No volume, no Mongo, and a redeploy cannot
 * cause a repost.
 */
function watermarkFromMessages(texts) {
	if (!Array.isArray(texts)) return null;
	let best = null;
	for (const text of texts) {
		if (typeof text !== "string") continue;
		for (const match of text.matchAll(/#(\d{3,})/g)) {
			const n = parseInt(match[1], 10);
			if (Number.isFinite(n) && (best === null || n > best)) best = n;
		}
	}
	return best;
}

/** One commit as a Discord line. No em dashes: this is copy a human reads. */
function formatCommitLine(commit) {
	const changeset = changesetOf(commit);
	const author = typeof commit?.user?.name === "string" ? commit.user.name : "unknown";
	const branch = typeof commit?.branch === "string" ? commit.branch : "?";
	const message = (typeof commit?.message === "string" ? commit.message : "").replace(/\s+/g, " ").trim();
	// Long commit bodies exist and a 2000-char cap is shared with every other line
	// in the batch, so one essay cannot crowd the rest out.
	const short = message.length > 180 ? `${message.slice(0, 177)}...` : message;
	const tag = isRustPlusRelated(commit) ? "**[RUST+]** " : "";
	return `${tag}\`#${changeset}\` \`${branch}\` **${author}**: ${short}`;
}

/**
 * Split lines into messages under the Discord cap.
 *
 * A single line longer than the cap would otherwise loop forever or be silently
 * dropped, so it gets hard-truncated into its own message.
 */
function chunkLines(lines, maxChars = MAX_MESSAGE_CHARS) {
	const chunks = [];
	let current = [];
	let length = 0;
	for (const line of lines) {
		const text = typeof line === "string" ? line : String(line);
		const safe = text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
		if (current.length && length + safe.length + 1 > maxChars) {
			chunks.push(current.join("\n"));
			current = [];
			length = 0;
		}
		current.push(safe);
		length += safe.length + 1;
	}
	if (current.length) chunks.push(current.join("\n"));
	return chunks;
}

module.exports = {
	RUSTPLUS_KEYWORDS,
	MAX_MESSAGE_CHARS,
	isRustPlusRelated,
	changesetOf,
	newCommitsSince,
	highestChangeset,
	watermarkFromMessages,
	formatCommitLine,
	chunkLines,
};
