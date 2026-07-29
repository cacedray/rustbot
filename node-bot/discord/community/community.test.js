const test = require("node:test");
const assert = require("node:assert");
const { describe: describeHealth } = require("./presence.js");
const { inviteLink, parseCard, canReview } = require("./betaAccess.js");
const { PermissionFlagsBits } = require("discord.js");

// The three pieces of this bot that are pure decisions rather than Discord calls.
// Everything else is a round trip to the gateway and is verified live.

// ── the status light ────────────────────────────────────────────────────────
// The rule under test: the colour comes from the ALERT table, which is already
// grace-filtered, never from the raw numbers. A disconnected bot mid-grace is
// still green, because the game servers reboot daily and a light that goes red
// every day is a light nobody reads.

test("green when nothing is wrong, and it names the bot count", () => {
	const view = describeHealth({ status: "ok", bots: { total: 3, connected: 3 }, alerts: [] });
	assert.strictEqual(view.status, "online");
	assert.strictEqual(view.text, "service live · 3 bots");
});

test("no bots running is still healthy, and says nothing about counts", () => {
	const view = describeHealth({ status: "ok", bots: { total: 0, connected: 0 }, alerts: [] });
	assert.strictEqual(view.status, "online");
	assert.strictEqual(view.text, "service live");
});

test("both numbers appear only when they disagree", () => {
	const view = describeHealth({ status: "ok", bots: { total: 4, connected: 2 }, alerts: [] });
	assert.strictEqual(view.text, "service live · 2/4 bots");
});

test("one bot is singular", () => {
	const view = describeHealth({ status: "ok", bots: { total: 1, connected: 1 }, alerts: [] });
	assert.strictEqual(view.text, "service live · 1 bot");
});

test("a warning is yellow and shows the alert's own title", () => {
	const view = describeHealth({
		status: "degraded",
		bots: { total: 2, connected: 1 },
		alerts: [{ severity: "WARNING", title: "1 of 2 bots are disconnected" }],
	});
	assert.strictEqual(view.status, "idle");
	assert.strictEqual(view.text, "1 of 2 bots are disconnected");
});

test("critical wins over a warning that was raised first", () => {
	const view = describeHealth({
		status: "outage",
		alerts: [
			{ severity: "WARNING", title: "bm-gateway is not answering" },
			{ severity: "CRITICAL", title: "MongoDB is unreachable" },
		],
	});
	assert.strictEqual(view.status, "dnd");
	assert.strictEqual(view.text, "MongoDB is unreachable");
});

test("unknown is yellow, not green: the first pass has not run yet", () => {
	const view = describeHealth({ status: "unknown" });
	assert.strictEqual(view.status, "idle");
	assert.strictEqual(view.text, "starting up");
});

test("a body with no status at all is treated as unknown, never as ok", () => {
	assert.strictEqual(describeHealth({}).status, "idle");
});

test("an alert title longer than Discord allows is truncated, not dropped", () => {
	const view = describeHealth({
		status: "outage",
		alerts: [{ severity: "CRITICAL", title: "x".repeat(400) }],
	});
	assert.ok(view.text.length <= 120);
	assert.ok(view.text.endsWith("…"));
});

// ── the invite link ─────────────────────────────────────────────────────────
// Codes are `nonce/expiry/sig`. The slashes MUST be encoded: unencoded they read
// as path separators to anything sitting between Discord and the app.

test("the code is encoded, slashes included", () => {
	const link = inviteLink("https://rustbot.ccdray.com", "abc/1234567890/sig");
	assert.strictEqual(
		link,
		"https://rustbot.ccdray.com/login?invite=abc%2F1234567890%2Fsig",
	);
});

test("a trailing slash on the app url does not double up", () => {
	const link = inviteLink("https://rustbot.ccdray.com/", "a/b/c");
	assert.ok(link.startsWith("https://rustbot.ccdray.com/login?invite="));
});

// ── the review card as the only state store ─────────────────────────────────
// There is no database behind the queue: the card's footer IS the record, so a
// redeploy mid-queue has to be able to read its own writing back.

const card = (footer, authorId = "self") => ({
	author: { id: authorId },
	embeds: [{ footer: { text: footer } }],
});

test("a card round-trips the requester id and its state", () => {
	const parsed = parseCard(card("rustbot-beta-review · 12345 · open"), "self");
	assert.deepStrictEqual(parsed, { userId: "12345", state: "open" });
});

test("somebody else's message is not a card", () => {
	assert.strictEqual(parseCard(card("rustbot-beta-review · 1 · open", "someone"), "self"), null);
});

test("our own message without the marker is not a card", () => {
	assert.strictEqual(parseCard(card("just a footer"), "self"), null);
});

test("a truncated footer is refused rather than half-read", () => {
	assert.strictEqual(parseCard(card("rustbot-beta-review · 12345"), "self"), null);
});

// ── release announcements ──────────────────────────────────────────────────
// The only way this bot can spam a public channel, so the rules are pinned:
// post once ever, edit in place on a change, and treat an unreadable history as
// "already posted" rather than as permission to post again.

const { Announcements, RELEASES, keyLine } = require("./announcements.js");

// `existing` is a list of {content, authorId?} already in the channel. The fake
// messages are built HERE so their edit() records into this harness's own array —
// building them outside it was a bug in the first version of these tests, and it
// showed up as the code looking broken when the harness was.
const announceHarness = ({ existing = [], fetchThrows = false } = {}) => {
	const sent = [];
	const edited = [];
	const messages = existing.map(({ content, authorId = "self" }) => ({
		author: { id: authorId },
		content,
		edit: async ({ content: next }) => edited.push(next),
	}));
	const channel = {
		name: "announcements",
		isTextBased: () => true,
		messages: {
			fetch: async () => {
				if (fetchThrows) throw new Error("429 rate limited");
				return { find: (fn) => messages.find(fn) };
			},
		},
		send: async ({ content }) => {
			sent.push(content);
			return { crosspost: async () => {} };
		},
	};
	const guild = { channels: { cache: { find: (fn) => (fn(channel) ? channel : undefined) } } };
	const client = { user: { id: "self" } };
	return { guild, client, sent, edited };
};

const ONE = [{ version: "v9.9.9", body: "## v9.9.9 is live\n\nbody text" }];

test("a release is announced when the channel has nothing", async () => {
	const h = announceHarness();
	await new Announcements(h.client, h.guild).run(ONE);
	assert.deepStrictEqual(h.sent, ["## v9.9.9 is live\n\nbody text"]);
});

test("an already-announced release is not posted twice", async () => {
	const h = announceHarness({ existing: [{ content: "## v9.9.9 is live\n\nbody text" }] });
	await new Announcements(h.client, h.guild).run(ONE);
	assert.deepStrictEqual(h.sent, []);
	assert.deepStrictEqual(h.edited, []);
});

test("an edited body updates the existing message instead of adding one", async () => {
	const h = announceHarness({ existing: [{ content: "## v9.9.9 is live\n\nOLD text" }] });
	await new Announcements(h.client, h.guild).run(ONE);
	assert.deepStrictEqual(h.sent, []);
	assert.deepStrictEqual(h.edited, ["## v9.9.9 is live\n\nbody text"]);
});

test("somebody else's message with the same heading is not mistaken for ours", async () => {
	const h = announceHarness({
		existing: [{ content: "## v9.9.9 is live\n\nbody text", authorId: "someone-else" }],
	});
	await new Announcements(h.client, h.guild).run(ONE);
	assert.deepStrictEqual(h.sent, ["## v9.9.9 is live\n\nbody text"]);
});

test("an unreadable history posts NOTHING, rather than assuming it is clear", async () => {
	const harness = announceHarness({ fetchThrows: true });
	await new Announcements(harness.client, harness.guild).run(ONE);
	assert.deepStrictEqual(harness.sent, []);
});

test("the shipped v0.2.0 announcement is well formed", () => {
	const release = RELEASES.find((r) => r.version === "v0.2.0");
	assert.ok(release, "v0.2.0 must be in RELEASES");
	// The heading is the idempotency key; a body whose first line drifted from the
	// version would repost on the next deploy instead of editing.
	assert.strictEqual(keyLine(release.body), "## v0.2.0 is live");
	// Discord's own ceiling.
	assert.ok(release.body.length <= 2000, "must fit one Discord message");
	// The standing copy rule: no em dashes in anything a user reads.
	assert.ok(!release.body.includes("—"), "no em dashes in user-facing copy");
	// The channel mention has to be a real id or it renders as dead text.
	assert.match(release.body, /<#\d{17,20}>/);
});

// ── who may approve ────────────────────────────────────────────────────────
// The channel is staff-only by construction; this is the belt for the day its
// overwrites get widened by accident.

const member = (...flags) => ({
	permissions: { has: (flag) => flags.includes(flag) },
});

test("admin, manage-guild and moderator all count as reviewers", () => {
	assert.ok(canReview(member(PermissionFlagsBits.Administrator)));
	assert.ok(canReview(member(PermissionFlagsBits.ManageGuild)));
	// Moderator in the server layout holds KickMembers and NOT ManageGuild.
	assert.ok(canReview(member(PermissionFlagsBits.KickMembers)));
});

test("a plain member cannot approve, even seeing the channel", () => {
	assert.ok(!canReview(member(PermissionFlagsBits.SendMessages)));
});
