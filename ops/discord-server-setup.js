#!/usr/bin/env node
/**
 * Builds the Rustbot Discord server: roles, categories, channels, permission
 * overwrites, Community mode, AutoMod, and the alert webhook.
 *
 * It is IDEMPOTENT and NON-DESTRUCTIVE: everything is matched by name, existing
 * things are updated in place, and nothing is ever deleted. Re-run it after
 * editing LAYOUT below and only the difference is applied.
 *
 *   node ops/discord-server-setup.js            # apply
 *   node ops/discord-server-setup.js --dry-run  # print what it would do
 *
 * Credentials come from ops/.env.discord (gitignored by the .env rule):
 *
 *   DISCORD_SETUP_TOKEN=...   # bot token of an app invited with Administrator
 *   DISCORD_GUILD_ID=...      # right-click the server -> Copy Server ID
 *
 * The webhook URL it creates is written to ops/discord-setup.local (gitignored
 * via *.local) rather than printed in full — a webhook URL is a credential, and
 * the terminal scrollback is not where those should live.
 *
 * BEFORE RUNNING: drag the bot's own role to the TOP of Server Settings ->
 * Roles. Discord's role hierarchy is positional, and Administrator does not
 * bypass it — a bot can never manage a role sitting above its own, and it
 * cannot move its own role up. Roles this script creates land directly below
 * whatever position the bot's role is in at the time.
 */

const fs = require("fs");
const path = require("path");

const API = "https://discord.com/api/v10";
const DRY = process.argv.includes("--dry-run");
// --only <channel-name>: add or update exactly ONE channel and its webhook, and
// touch nothing else. The full run is idempotent but sweeping — it re-PATCHes
// every role, category and channel, sets guild-wide flags and re-seeds content.
// That is right for building the server and wrong for "I just need one more
// channel on a server people are already using".
const ONLY = (() => {
	const i = process.argv.indexOf("--only");
	return i >= 0 ? process.argv[i + 1] : null;
})();

// ── Permission flags ────────────────────────────────────────────────────────
// BigInt because the bitfield passed 2^31 years ago; the API takes them as
// decimal strings.
const P = {
	CREATE_INSTANT_INVITE: 1n << 0n,
	KICK_MEMBERS: 1n << 1n,
	BAN_MEMBERS: 1n << 2n,
	ADMINISTRATOR: 1n << 3n,
	MANAGE_CHANNELS: 1n << 4n,
	MANAGE_GUILD: 1n << 5n,
	ADD_REACTIONS: 1n << 6n,
	VIEW_AUDIT_LOG: 1n << 7n,
	STREAM: 1n << 9n,
	VIEW_CHANNEL: 1n << 10n,
	SEND_MESSAGES: 1n << 11n,
	SEND_TTS_MESSAGES: 1n << 12n,
	MANAGE_MESSAGES: 1n << 13n,
	EMBED_LINKS: 1n << 14n,
	ATTACH_FILES: 1n << 15n,
	READ_MESSAGE_HISTORY: 1n << 16n,
	MENTION_EVERYONE: 1n << 17n,
	USE_EXTERNAL_EMOJIS: 1n << 18n,
	CONNECT: 1n << 20n,
	SPEAK: 1n << 21n,
	MUTE_MEMBERS: 1n << 22n,
	DEAFEN_MEMBERS: 1n << 23n,
	MOVE_MEMBERS: 1n << 24n,
	USE_VAD: 1n << 25n,
	CHANGE_NICKNAME: 1n << 26n,
	MANAGE_NICKNAMES: 1n << 27n,
	MANAGE_ROLES: 1n << 28n,
	MANAGE_WEBHOOKS: 1n << 29n,
	USE_APPLICATION_COMMANDS: 1n << 31n,
	MANAGE_EVENTS: 1n << 33n,
	MANAGE_THREADS: 1n << 34n,
	CREATE_PUBLIC_THREADS: 1n << 35n,
	SEND_MESSAGES_IN_THREADS: 1n << 38n,
	MODERATE_MEMBERS: 1n << 40n,
};
const bits = (...names) => names.reduce((acc, n) => acc | P[n], 0n);
const str = (v) => v.toString();

const TEXT = 0, VOICE = 2, CATEGORY = 4, ANNOUNCEMENT = 5, FORUM = 15;

// ── The layout ──────────────────────────────────────────────────────────────
// Edit this and re-run. `access` picks a permission preset (see overwritesFor);
// a channel may override its category's preset with its own `access`.
const BRAND = 0xcd412b; // the web UI's accent

const LAYOUT = {
	roles: [
		// Created top-down: each new role lands just above @everyone, so the
		// LAST one here ends up lowest. Keep Muted last.
		//
		// Owner is a DISPLAY tier, not a capability one: the guild owner already
		// has every permission by virtue of owning the server, and no permission
		// bit adds anything to that. It exists so the member list shows who runs
		// this, hoisted in its own group above Admin. Assigned automatically to
		// the guild's actual owner (see assignOwnerRole) rather than to a pasted
		// user id.
		{ name: "Owner", color: 0xf0b232, hoist: true, perms: bits("ADMINISTRATOR") },
		{ name: "Admin", color: BRAND, hoist: true, perms: bits("ADMINISTRATOR") },
		{
			name: "Moderator",
			color: 0x5865f2,
			hoist: true,
			perms: bits(
				"VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "ADD_REACTIONS",
				"EMBED_LINKS", "ATTACH_FILES", "MANAGE_MESSAGES", "MANAGE_THREADS",
				"KICK_MEMBERS", "BAN_MEMBERS", "MODERATE_MEMBERS", "MANAGE_NICKNAMES",
				"VIEW_AUDIT_LOG", "MUTE_MEMBERS", "DEAFEN_MEMBERS", "MOVE_MEMBERS",
				"CONNECT", "SPEAK", "MANAGE_EVENTS",
			),
		},
		{ name: "Beta Tester", color: 0x3ba55c, hoist: false, perms: 0n },
		{ name: "Muted", color: 0x4f545c, hoist: false, perms: 0n },
	],

	categories: [
		{
			name: "INFORMATION",
			access: "readonly",
			channels: [
				{
					name: "welcome",
					topic: "Start here. Rules, what this bot is, and how to get it running.",
					rules: true, // becomes the Community rules channel
				},
				{
					name: "request-beta-access",
					topic: "Ask for a beta invite: react to the post and a staff member "
						+ "will look at it. Reactions only, no posting.",
					// Content is owned by the community bot
					// (node-bot/discord/community), which edits its own post in place
					// on every start rather than adding a second copy. It needs
					// botAccess because the readonly preset denies @everyone
					// SEND_MESSAGES, and this bot is not the one running this script.
					botAccess: "community",
				},
				{
					name: "announcements",
					topic: "Releases, downtime notices, wipe-day news. Follow this channel to get it in your own server.",
					announcement: true, // converted to an Announcement channel once Community is on
					// The community bot posts release announcements here itself
					// (discord/community/announcements.js) — only its own process
					// holds its token, so a notice "from the bot" cannot come from
					// anywhere else. MANAGE_MESSAGES in the preset is also what lets
					// it PUBLISH, without which followers in other servers receive
					// nothing.
					botAccess: "community",
				},
				{
					name: "status",
					topic: "Service status: deploys, incidents, and the all-clear afterwards.",
				},
				{
					name: "changelog",
					topic: "What shipped, and when.",
				},
			],
		},
		{
			name: "COMMUNITY",
			access: "public",
			channels: [
				{ name: "general", topic: "Rust, the bot, everything else.", slowmode: 3 },
				{
					name: "support",
					topic: "Something not working? Ask here. One thread per problem.",
					forum: true,
					tags: ["needs-info", "investigating", "answered"],
				},
				{
					name: "bug-reports",
					topic: "Reproducible bugs only. Include: server, bot, what you typed, what happened.",
					forum: true,
					tags: ["open", "confirmed", "fixed", "cant-reproduce"],
				},
				{ name: "feature-requests", topic: "Ideas. React with 👍 on the ones you want.", slowmode: 10 },
				{
					name: "bot-commands",
					// A reference, not a playground: the slash commands only do
					// anything in a channel bound to somebody's own Rust server, so
					// there is nothing to "try" here. `access` overrides the
					// category's preset for this one channel.
					access: "readonly",
					topic: "Every command the bot knows. Read-only, questions go in #support.",
					commandDoc: true, // seeded/refreshed by seedCommandDoc()
				},
				{ name: "General", type: VOICE },
			],
		},
		{
			name: "BETA",
			access: "beta",
			channels: [
				{
					name: "beta",
					topic: "Features that are on, but not finished. Expect them to break.",
				},
			],
		},
		{
			name: "STAFF",
			access: "staff",
			channels: [
				{ name: "staff-chat", topic: "Private." },
				{
					name: "rust-commits",
					topic: "New commits on Facepunch's rust_reboot/main, polled hourly. "
						+ "Anything Rust+ shaped is tagged [RUST+] and pings.",
					// The watcher's ONLY state store, same trick as the queue below:
					// the highest #changeset already posted here IS the watermark. So
					// clearing this channel makes it silently adopt the current feed
					// head rather than replay history.
					// See discord/community/commitWatcher.js.
					botAccess: "community",
				},
				{
					name: "beta-requests",
					topic: "The beta-access queue. One card per request: ✅ approves, DMs "
						+ "the sign-up link and grants Beta Tester. ❌ denies.",
					// The queue's ONLY state store: each card's footer carries the
					// requester's id and whether it is still open, so a redeploy
					// mid-queue loses nothing. Nothing in Mongo backs this.
					botAccess: "community",
				},
				{
					name: "alerts",
					topic: "Automated alerts from the backend health monitor. ALERT_WEBHOOK_URL points here.",
					webhook: "Rustbot Alerts", // the ALERT_WEBHOOK_URL destination
				},
				{
					name: "vps-status",
					topic: "Live container memory on the production VPS. One message, "
						+ "edited every 30s by ops/vps-monitor.py.",
					// Admin-only, tighter than the STAFF category's own preset:
					// this board carries the shape of the production host, and
					// mods have no operational reason to see it.
					access: "adminonly",
					webhook: { name: "Rustbot VPS Monitor", env: "VPS_MONITOR_WEBHOOK_URL" },
				},
				{
					name: "discord-updates",
					topic: "Discord's own notices to server admins.",
					updates: true, // Community public_updates_channel
				},
			],
		},
	],
};

// Guild-wide @everyone baseline. Anything not listed is denied by default.
const EVERYONE_BASE = bits(
	"VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "ADD_REACTIONS",
	"EMBED_LINKS", "ATTACH_FILES", "USE_EXTERNAL_EMOJIS", "USE_APPLICATION_COMMANDS",
	"CREATE_PUBLIC_THREADS", "SEND_MESSAGES_IN_THREADS", "CREATE_INSTANT_INVITE",
	"CONNECT", "SPEAK", "USE_VAD", "STREAM", "CHANGE_NICKNAME",
);
// Deliberately absent: MENTION_EVERYONE (one @everyone from a stranger reaches
// every member) and SEND_TTS_MESSAGES.

// ── HTTP ────────────────────────────────────────────────────────────────────
let TOKEN = "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, endpoint, body, reason = "rustbot server setup") {
	for (let attempt = 0; attempt < 6; attempt++) {
		const res = await fetch(API + endpoint, {
			method,
			headers: {
				Authorization: `Bot ${TOKEN}`,
				"Content-Type": "application/json",
				"X-Audit-Log-Reason": reason,
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});

		if (res.status === 429) {
			// Global and per-route buckets both answer this way; the header is
			// authoritative, so wait exactly as long as told plus a little.
			const wait = Number(res.headers.get("retry-after") || 1) * 1000 + 300;
			console.log(`   rate limited, waiting ${Math.round(wait / 1000)}s`);
			await sleep(wait);
			continue;
		}
		if (res.status >= 500) {
			await sleep(1000 * (attempt + 1));
			continue;
		}

		const text = await res.text();
		let json = null;
		try { json = text ? JSON.parse(text) : null; } catch { /* keep raw */ }

		if (!res.ok) {
			const err = new Error(
				`${method} ${endpoint} -> ${res.status} ${text.slice(0, 400)}`,
			);
			err.status = res.status;
			throw err;
		}
		// Discord's write endpoints are not free of each other; a small gap
		// keeps a 40-call run from tripping the bucket at all.
		await sleep(120);
		return json;
	}
	throw new Error(`${method} ${endpoint} gave up after retries`);
}

// Attempt something optional. A failure here is reported, not fatal — Community
// mode and AutoMod both depend on server state we do not fully control.
async function optional(label, fn) {
	try {
		await fn();
		console.log(`   ok   ${label}`);
		return true;
	} catch (e) {
		console.log(`   SKIP ${label}: ${e.message.split("\n")[0]}`);
		return false;
	}
}

// ── Permission presets ──────────────────────────────────────────────────────
function overwritesFor(access, ids, botAccess) {
	const { everyone, admin, mod, beta, muted, botRole, communityBot } = ids;
	const staffAllow = bits(
		"VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "ADD_REACTIONS",
		"EMBED_LINKS", "ATTACH_FILES", "MANAGE_MESSAGES", "CONNECT", "SPEAK",
	);
	const mutedDeny = bits(
		"SEND_MESSAGES", "ADD_REACTIONS", "SEND_MESSAGES_IN_THREADS",
		"CREATE_PUBLIC_THREADS", "SPEAK",
	);
	const ow = [];
	const push = (id, allow, deny) => {
		if (id) ow.push({ id, type: 0, allow: str(allow), deny: str(deny) });
	};

	if (access === "readonly") {
		push(everyone,
			bits("VIEW_CHANNEL", "READ_MESSAGE_HISTORY", "ADD_REACTIONS"),
			bits("SEND_MESSAGES", "CREATE_PUBLIC_THREADS", "SEND_MESSAGES_IN_THREADS"));
		push(admin, staffAllow, 0n);
		push(mod, staffAllow, 0n);
	} else if (access === "public") {
		push(everyone,
			bits("VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY", "ADD_REACTIONS",
				"EMBED_LINKS", "ATTACH_FILES", "USE_APPLICATION_COMMANDS",
				"CREATE_PUBLIC_THREADS", "SEND_MESSAGES_IN_THREADS", "CONNECT", "SPEAK"),
			bits("MENTION_EVERYONE", "SEND_TTS_MESSAGES"));
		push(muted, 0n, mutedDeny);
	} else if (access === "beta") {
		push(everyone, 0n, bits("VIEW_CHANNEL"));
		push(beta, bits("VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY",
			"ADD_REACTIONS", "EMBED_LINKS", "ATTACH_FILES"), 0n);
		push(admin, staffAllow, 0n);
		push(mod, staffAllow, 0n);
		push(muted, 0n, mutedDeny);
	} else if (access === "staff") {
		push(everyone, 0n, bits("VIEW_CHANNEL"));
		push(admin, staffAllow, 0n);
		push(mod, staffAllow, 0n);
		// The bot needs to see the alerts channel to own a webhook in it.
		push(botRole, bits("VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY",
			"EMBED_LINKS", "MANAGE_WEBHOOKS"), 0n);
	} else if (access === "adminonly") {
		// "staff" minus Mod. A channel inside the STAFF category can be tighter
		// than the category — Discord resolves the CHANNEL's overwrites, so the
		// category granting Mod does not leak in. Mod is denied explicitly
		// rather than merely left ungranted, because a future role-level
		// VIEW_CHANNEL grant would otherwise silently open this.
		push(everyone, 0n, bits("VIEW_CHANNEL"));
		push(mod, 0n, bits("VIEW_CHANNEL"));
		push(admin, staffAllow, 0n);
		push(botRole, bits("VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY",
			"EMBED_LINKS", "MANAGE_WEBHOOKS"), 0n);
	}

	// Composes ON TOP of the preset above, for the beta-access channels.
	//
	// The community bot (node-bot/discord/community) is a SEPARATE Discord
	// application from the one running this script — it has to be, because a bot's
	// presence is global across every guild it joins and the product bot cannot
	// show "service live" here without showing it in every user's own server. Being
	// separate, it has its own managed role and inherits none of the grants above:
	// in a staff channel it cannot even see the messages, and in a readonly one it
	// cannot post.
	//
	// MANAGE_MESSAGES is the one that looks surprising. It clears each person's
	// reaction after reading it, which is what keeps the request post at a count of
	// one and, more importantly, is what lets somebody ask again after a denial.
	if (botAccess === "community") {
		if (communityBot) {
			push(communityBot, bits("VIEW_CHANNEL", "SEND_MESSAGES", "READ_MESSAGE_HISTORY",
				"ADD_REACTIONS", "EMBED_LINKS", "MANAGE_MESSAGES"), 0n);
		} else {
			communityBotMissing = true;
		}
	}
	return ow;
}

// ── Steps ───────────────────────────────────────────────────────────────────
async function ensureRoles(guildId, existing, botTopPosition) {
	const ids = {};
	for (const spec of LAYOUT.roles) {
		const found = existing.find((r) => r.name === spec.name);
		const payload = {
			name: spec.name,
			permissions: str(spec.perms),
			color: spec.color,
			hoist: spec.hoist,
			mentionable: false,
		};
		if (found) {
			if (!DRY) await req("PATCH", `/guilds/${guildId}/roles/${found.id}`, payload);
			console.log(`   role  ${spec.name} (updated)`);
			ids[spec.name] = found.id;
			if (found.position >= botTopPosition) {
				console.log(
					`   WARN  "${spec.name}" is tied with or above the bot's role ` +
					`(position ${found.position}). Ties resolve by role id, not intent.`,
				);
			}
		} else {
			if (DRY) { console.log(`   role  ${spec.name} (would create)`); ids[spec.name] = null; continue; }
			const role = await req("POST", `/guilds/${guildId}/roles`, payload);
			console.log(`   role  ${spec.name} (created)`);
			ids[spec.name] = role.id;
		}
	}
	return ids;
}

/**
 * Put the created roles in order directly below the bot's own role.
 *
 * Discord creates every new role at position 1, so a fresh run leaves them all
 * TIED with each other and with the bot. A tie counts as "above" for every
 * permission check that compares hierarchy — so tied roles cannot be assigned
 * by the bot, and a Moderator cannot time out someone holding Beta Tester.
 */
async function orderRoles(guildId, roleIds, botTop, helperRoleIds = []) {
	const names = LAYOUT.roles.map((r) => r.name).filter((n) => roleIds[n]);
	const helpers = helperRoleIds.filter(Boolean);

	// One layout, top to bottom: the setup bot, then any OTHER bot role that has
	// to outrank the humans, then the humans, then @everyone at 0.
	//
	// The community bot is the "other bot role". It hands out Beta Tester on
	// approval and a bot can never assign a role at or above its own, so its
	// position is assigned here rather than left wherever Discord happened to put
	// it. Leaving it out was not merely untidy: the humans would be packed into
	// the top slots, pushing that role below Beta Tester and breaking the grant in
	// the quietest possible way, since approval would still send the invite link
	// and only the role would fail.
	let next = botTop - 1; // strictly below the bot: a tie resolves by id, not intent
	const payload = [];
	for (const id of helpers) payload.push({ id, position: next-- });

	// next is now the highest slot left for the human roles, which need to run
	// down to position 1 with @everyone keeping 0.
	if (next < names.length) {
		throw new Error(
			`${names.length} roles to place but only ${Math.max(0, next)} position(s) ` +
			`free below the ${helpers.length + 1} bot role(s) above them — drag the ` +
			`setup bot's role to the TOP of Server Settings -> Roles and re-run`,
		);
	}
	for (const name of names) payload.push({ id: roleIds[name], position: next-- });

	await req("PATCH", `/guilds/${guildId}/roles`, payload);
}

/**
 * Give the guild's actual owner the Owner role.
 *
 * <p>Derived from {@code guild.owner_id} rather than a configured user id: the
 * one thing that cannot be pasted wrong, and it stays correct if the server ever
 * changes hands. Idempotent — Discord treats adding a role someone already holds
 * as a no-op.
 */
async function assignOwnerRole(guildId, ownerId, roleId) {
	if (!roleId || !ownerId) return;
	await req("PUT", `/guilds/${guildId}/members/${ownerId}/roles/${roleId}`);
}

// The community bot's application name, which is also the name Discord gives its
// managed role when it joins. Override if the app is named something else.
const COMMUNITY_BOT_ROLE = process.env.COMMUNITY_BOT_ROLE || "Rustbot Status";

/** The community bot's managed role, or null when that bot is not in the server. */
function findCommunityBotRole(roles) {
	const found = roles.find(
		(r) => r.managed && r.name.toLowerCase() === COMMUNITY_BOT_ROLE.toLowerCase(),
	);
	return found ? found.id : null;
}

// Set when a forum channel had to be created as plain text instead.
let forumFellBack = false;

// Set when a channel asked for the community bot's grant and that bot is not in
// the server yet. Reported at the end rather than thrown: the rest of the layout
// is still worth applying, and the fix is to invite the bot and re-run.
let communityBotMissing = false;

async function ensureChannel(guildId, existing, spec, parentId, access, ids) {
	const type = spec.type ?? (spec.forum ? FORUM : TEXT);
	const norm = spec.name.toLowerCase().replace(/\s+/g, "-");
	// Match on name AND type: a voice "General" and a text "#general" are two
	// different channels that normalise to the same name. Two shapes count as
	// the same channel across runs — a text channel already converted to
	// Announcement, and a forum that fell back to text before Community was on.
	const compatible = (c) =>
		c.type === type ||
		(type === TEXT && c.type === ANNOUNCEMENT) ||
		(type === FORUM && c.type === TEXT);
	const found = existing.find(
		(c) => (c.name === norm || c.name === spec.name) && compatible(c),
	);

	const payload = {
		name: spec.name,
		type,
		parent_id: parentId,
		permission_overwrites: overwritesFor(access, ids, spec.botAccess),
	};
	if (spec.topic) payload.topic = spec.topic;
	if (spec.slowmode) payload.rate_limit_per_user = spec.slowmode;
	const tags = spec.tags
		? spec.tags.map((name) => ({ name, moderated: false }))
		: null;

	if (found) {
		if (!DRY) {
			// type is not patchable (except text<->announcement, done later), and
			// available_tags is rejected on anything that is not a forum.
			const { type: _t, ...patch } = payload;
			if (tags && found.type === FORUM) patch.available_tags = tags;
			await req("PATCH", `/channels/${found.id}`, patch);
		}
		console.log(`   chan  #${spec.name} (updated)`);
		return found.id;
	}
	if (tags && type === FORUM) payload.available_tags = tags;
	if (DRY) { console.log(`   chan  #${spec.name} (would create, type ${type})`); return null; }

	let created;
	try {
		created = await req("POST", `/guilds/${guildId}/channels`, payload);
	} catch (e) {
		if (spec.forum) {
			// Forums can need the COMMUNITY feature. Fall back so the run
			// completes; the channel has to be recreated by hand afterwards,
			// because Discord cannot convert a text channel into a forum.
			forumFellBack = true;
			console.log(`   chan  #${spec.name}: forum unavailable, creating as text`);
			const { available_tags: _a, ...textPayload } = payload;
			created = await req("POST", `/guilds/${guildId}/channels`,
				{ ...textPayload, type: TEXT });
		} else throw e;
	}
	console.log(`   chan  #${spec.name} (created)`);
	return created.id;
}

async function seedMessages(channels, guildName) {
	const welcome = channels["welcome"];
	if (!welcome) return;
	const existing = await req("GET", `/channels/${welcome}/messages?limit=5`);
	if (existing.length) { console.log("   seed  #welcome already has messages, left alone"); return; }

	await req("POST", `/channels/${welcome}/messages`, {
		embeds: [{
			title: `Welcome to ${guildName}`,
			color: BRAND,
			description:
				"This is the home of **Rustbot** — a Rust+ companion bot that lives in " +
				"your team chat: map events, smart devices, shop lookups, player tracking " +
				"and a live server dashboard.\n\n" +
				"**Getting started** → https://rustbot.ccdray.com\n" +
				"**Something broken?** → open a thread in the support channel\n" +
				"**Found a bug?** → the bug-reports channel, with steps to reproduce",
			fields: [{
				name: "Rules",
				value:
					"1. Be civil. Disagree about anything except each other.\n" +
					"2. No advertising, no DM spam, no scam links.\n" +
					"3. Keep support in support threads — it makes them searchable.\n" +
					"4. Nothing NSFW, nothing illegal.\n" +
					"5. Never share your Rust+ pairing credentials or tokens, here or in DMs. " +
					"Nobody from staff will ask for them.",
			}],
			footer: { text: "Rules can be edited any time — this message is just a starting point." },
		}],
	});
	console.log("   seed  posted the welcome/rules message");
}

// ── #bot-commands: the command reference ────────────────────────────────────
// Mirrors web/src/pages/Docs.tsx, which in turn mirrors node-bot's
// RustCommandHandler. When a command changes there, change it here too.
//
// One embed per message rather than one message with seven embeds: a re-run can
// then EDIT each block in place (PATCH keeps the message id, so nobody gets a
// notification and the channel does not grow a second copy underneath the
// first), and each block gets its own jump link.
const lines = (...l) => l.join("\n");

function commandDocBlocks(channelIds) {
	const ref = (name) =>
		channelIds[name] ? `<#${channelIds[name]}>` : `#${name}`;

	return [
		{
			title: "Rustbot commands",
			color: BRAND,
			description: lines(
				"The bot sits in your team chat. Type these in game, or in the Discord " +
					"channel you bind it to; both work the same. Multi-word names go in `\"quotes\"`.",
				"",
				"Dashboard and full docs: https://rustbot.ccdray.com",
			),
			fields: [
				{
					name: "Getting started",
					value: lines(
						"**1.** Link Rust+ once: the settings gear on the dashboard, then \"Link with Rust+\".",
						"**2.** Pair the server in game (`ESC → Rust+ → Pair`), then switch it on from the dashboard.",
						"**3.** Say `!help` in team chat. Smart switches, alarms and storage monitors join by pairing them from their in-game panel.",
					),
				},
			],
		},
		{
			title: "Server & events",
			color: BRAND,
			description: lines(
				"`!pop` players online, current and max",
				"`!time` in-game clock, plus the minutes left until sunset or sunrise",
				"`!wipe` when the server last wiped, and the next scheduled wipe",
				"`!heli` patrol helicopter: current grid, or how long since it left",
				"`!cargo` cargo ship: current grid, or how long since it left",
				"`!small` `!large` minutes since that oil rig was last called",
			),
			fields: [
				{
					name: "Shops",
					value: lines(
						"`!price \"item\"` shops selling the item, any currency",
						"`!price \"currency\" \"item\"` shops selling it for that currency, with prices",
						"`!find \"item\"` the 5 best buying options: price, currency and grid",
						"`!compete \"item\"` the price to beat if you want to sell it, per currency",
						"`!watch \"item\"` announce whenever the item is newly listed or restocked",
						"`!unwatch \"item\"` `!watchlist` stop watching an item / list what is watched",
					),
				},
			],
		},
		{
			title: "Smart devices",
			color: BRAND,
			description: lines(
				"Pair the device in game first. Smart Alarms register themselves on pairing: " +
					"their alerts use the title and message you set in game, nothing else to do.",
				"",
				"`!add <name>` save the most recently paired switch or monitor under a name",
				"`!add <name> <id>` the same, for an older pairing",
				"`!t <name>` `!toggle` flip a switch, or a whole group, on or off",
				"`!toggleh <id>` flip a switch by its raw entity id",
				"`!devices` list every saved device",
				"`!remove <name>` forget a device",
			),
			fields: [
				{
					name: "Device groups",
					value: lines(
						"Toggling a group sets every member to the same state, so mixed switches converge.",
						"",
						"`!newgroup <group>` create an empty group",
						"`!gadd <group> <device>` add a saved device to a group",
						"`!gremove <group> <device>` take a device out of a group",
						"`!gdelete <group>` delete the group, the devices stay saved",
						"`!groups` list all groups and their members",
						"",
						"If a device and a group share a name, `!t` flips the device and " +
							"`!togglegroup <group>` is the explicit group form.",
					),
				},
				{
					name: "Upkeep",
					value: lines(
						"Pair a Storage Monitor on a tool cupboard to enable this.",
						"",
						"`!upkeep` every monitored TC with its remaining time, on one line",
						"`!upkeep <name>` one TC in full: exact time left plus wood, stone, frags and HQM stock",
					),
				},
			],
		},
		{
			title: "Player tracking",
			color: BRAND,
			description: lines(
				"Powered by BattleMetrics, so it works on servers that expose a player list " +
					"(most community and modded ones; Facepunch officials hide it). Players are " +
					"tracked by their stable id, so a rename does not shake them off.",
				"",
				"`!track <name>` track an online player by name, joins and leaves are announced in team chat",
				"`!tracki <id>` track by BattleMetrics id, also works while the player is offline",
				"`!untrack <name>` `!tracklist` stop tracking / list who is tracked",
				"`!online <name>` is a tracked player on right now, with last-seen when they are off. " +
					"Bare `!online` lists everyone tracked who is currently on",
			),
			fields: [
				{
					name: "Track groups",
					value: lines(
						"Pin an enemy team to a spot on the live map, the same groups you place " +
							"with **+ Group** on the dashboard.",
						"",
						"`!tgnew` drop a group where you are standing, so stand at their base and type it",
						"`!tgnew <grid>` or place it on a grid cell, e.g. `!tgnew F5`. Groups are named after their cell",
						"`!tgadd <group> <name>` add a player: online ones by name, offline ones by BattleMetrics id",
						"`!tgremove <group> <name>` take a player out of the group",
						"`!tgdelete <group>` delete the group and its member list",
						"`!tgroups` list every track group with who is online right now",
					),
				},
				{
					name: "Team",
					value: lines(
						"`!promote \"name\"` hand team lead to a teammate, works while the bot holds lead",
						"`!teamtimes` toggle online/offline and AFK announcements in team chat, off by default",
						"`!help` list every command in chat",
					),
				},
			],
		},
		{
			title: "Live dashboard",
			color: BRAND,
			description: lines(
				"Every running server has a live map page. Click the server's name on the " +
					"dashboard to open it; it updates itself every couple of seconds.",
				"",
				"- **Live map:** teammates with grid positions, patrol heli, cargo, heli crash " +
					"sites, oil rig calls, monuments and shops. Click a shop dot for its current " +
					"sell orders; stacked shops open as a list.",
				"- **Tracked panel:** every track group and tracked player in one place, with an " +
					"ALL / ONLINE filter. Group cards show who is on, offline entries show when " +
					"they were last seen.",
				"- **+ Group:** click the chip, then a spot on the map, to place a track group " +
					"there. Clicking its marker opens the member editor, the same list the `!tg` " +
					"commands manage.",
				"- **Switches & TC upkeep:** flip saved switches and whole device groups from the " +
					"browser; monitored TCs show their remaining upkeep and material stock.",
				"- **Command log:** live team chat in the browser. Type into it to talk in team " +
					"chat, or run any `!command` from there.",
			),
		},
		{
			title: "Automatic alerts",
			color: BRAND,
			description: lines(
				"No setup beyond pairing, the bot announces these on its own.",
				"",
				"- **Raid alarms:** a triggered Smart Alarm posts \"Raid Alert\" with your alarm's " +
					"title and message, in team chat and Discord. Works even while the bot hibernates.",
				"- **Map events:** patrol heli and cargo arriving, leaving or going down (with grid), " +
					"oil rig calls, and new vending machines.",
				"- **Deaths:** a teammate dying is announced with the grid it happened in.",
				"- **Join / leave:** teammates going online or offline are posted to the bound Discord channel.",
				"- **Upkeep:** \"LOW UPKEEP\" when a monitored TC drops under an hour, \"UPKEEP EXPIRED\" " +
					"when it runs dry.",
				"- **Housekeeping:** destroyed devices are removed automatically, and a server wipe " +
					"clears devices, groups and tracked players on its own.",
				"- **Hibernation:** after 24h with no teammate online the bot goes quiet to save " +
					"resources, and wakes the moment someone returns. Raid alarms still come through.",
			),
		},
		{
			title: "Discord",
			color: BRAND,
			description: lines(
				"**1.** Invite the bot with \"Add to Discord\" in the dashboard header.",
				"**2.** Type `!discord` in team chat. The bot answers with the exact `!bind` line " +
					"to paste into the Discord channel you want.",
				"",
				"One server per channel; `!switch <server>` rebinds a busy one. Once bound, chat " +
					"flows both ways: team chat mirrors into the channel, plain Discord messages are " +
					"relayed into team chat as *name: text*, and every `!command` works from Discord " +
					"too. The slash versions (`/pop`, `/price`, `/track`, …) work in a bound channel " +
					"as well, and only there.",
				"",
				"Something not working, or missing from this list? Ask in #support.",
			),
			fields: [
				{
					name: "Good to know",
					value: lines(
						"- Rust chat only renders ASCII, so fancy characters in names show up as `?` " +
							"in game. The Discord side always gets the real name.",
						"- In-game replies are capped at 128 characters, so long lists are shortened or split.",
						"- Multi-word item and player names need `\"quotes\"`.",
					),
				},
			],
			footer: { text: "Mirrors the docs page in the dashboard." },
		},
	].map((embed) => ({
		...embed,
		description: embed.description.replace(/#support\b/g, ref("support")),
	}));
}

/**
 * Post — or on a re-run, edit — the command reference in #bot-commands.
 *
 * Idempotent by position: the bot's own messages in the channel, oldest first,
 * are matched 1:1 against the blocks. Editing beats delete-and-repost because
 * the message ids survive, so links into the channel keep working.
 */
async function seedCommandDoc(channelId, meId, channelIds) {
	const blocks = commandDocBlocks(channelIds);
	const history = await req("GET", `/channels/${channelId}/messages?limit=100`);
	// Discord hands back newest first.
	const mine = history.filter((m) => m.author.id === meId).reverse();
	const others = history.length - mine.length;

	for (let i = 0; i < blocks.length; i++) {
		const body = { embeds: [blocks[i]] };
		if (mine[i]) {
			await req("PATCH", `/channels/${channelId}/messages/${mine[i].id}`, body);
			console.log(`   doc   ${blocks[i].title} (updated)`);
		} else {
			await req("POST", `/channels/${channelId}/messages`, body);
			console.log(`   doc   ${blocks[i].title} (posted)`);
		}
	}
	if (mine.length > blocks.length) {
		console.log(
			`   NOTE  ${mine.length - blocks.length} older bot message(s) left over from a ` +
			`longer version of this doc — delete them by hand, this script never deletes.`,
		);
	}
	if (others) {
		console.log(
			`   NOTE  ${others} message(s) from other authors are still in the channel ` +
			`(it was writeable before) — delete them by hand if you want it clean.`,
		);
	}
}

// ── Main ────────────────────────────────────────────────────────────────────
async function main() {
	const envPath = path.join(__dirname, ".env.discord");
	if (fs.existsSync(envPath)) {
		for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
			const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
			if (m) process.env[m[1]] ??= m[2];
		}
	}
	TOKEN = process.env.DISCORD_SETUP_TOKEN || "";
	const guildId = process.env.DISCORD_GUILD_ID || "";
	if (!TOKEN || !guildId) {
		console.error(
			"Missing credentials. Create ops/.env.discord with:\n" +
			"  DISCORD_SETUP_TOKEN=<bot token>\n" +
			"  DISCORD_GUILD_ID=<server id>",
		);
		process.exit(1);
	}
	if (DRY) console.log("DRY RUN — nothing will be changed\n");

	// 1. Who am I, where am I, and can I actually do this?
	const me = await req("GET", "/users/@me");
	const guild = await req("GET", `/guilds/${guildId}`);
	const member = await req("GET", `/guilds/${guildId}/members/${me.id}`);
	const roles = await req("GET", `/guilds/${guildId}/roles`);

	const everyoneId = roles.find((r) => r.id === guildId).id;
	const myRoles = roles.filter((r) => member.roles.includes(r.id));
	const botTop = Math.max(0, ...myRoles.map((r) => r.position));
	const botManagedRole = myRoles.find((r) => r.managed);
	const isAdmin = myRoles.some((r) => (BigInt(r.permissions) & P.ADMINISTRATOR) !== 0n);

	console.log(`Guild:  ${guild.name} (${guildId})`);
	console.log(`Bot:    ${me.username} — top role position ${botTop}, admin: ${isAdmin}`);
	if (!isAdmin) {
		console.error(
			"\nThe bot does not have Administrator in this server. Re-invite it with\n" +
			"permissions=8, or grant its role Administrator, then re-run.",
		);
		process.exit(1);
	}
	const higher = roles.filter((r) => r.position > botTop && r.id !== everyoneId);
	if (higher.length) {
		console.log(
			`   NOTE  ${higher.length} role(s) sit above the bot: ` +
			`${higher.map((r) => r.name).join(", ")}. It cannot manage those.`,
		);
	}

	// 2. Baseline @everyone permissions.
	//    In --only mode the roles are READ, never written: existing members'
	//    permissions are not this run's business.
	console.log("\nRoles");
	let roleIds;
	if (ONLY) {
		roleIds = Object.fromEntries(roles.map((r) => [r.name, r.id]));
		console.log("   read  existing roles (--only: nothing written)");
	} else {
		if (!DRY) {
			await req("PATCH", `/guilds/${guildId}/roles/${everyoneId}`,
				{ permissions: str(EVERYONE_BASE) });
		}
		console.log("   role  @everyone (baseline set — no @everyone pings, no TTS)");
		roleIds = await ensureRoles(guildId, roles, botTop);
		if (!DRY) {
			// Re-read before ordering. Creating a role can shift every position, so
			// the ceiling has to be computed from the state that exists now rather
			// than the one this run started from.
			const after = await req("GET", `/guilds/${guildId}/roles`);
			const myTop = Math.max(0, ...after
				.filter((r) => member.roles.includes(r.id))
				.map((r) => r.position));
			const community = after.find(
				(r) => r.managed && r.name.toLowerCase() === COMMUNITY_BOT_ROLE.toLowerCase(),
			);
			await optional("hierarchy ordered: bots on top, then the human roles", () =>
				orderRoles(guildId, roleIds, myTop, [community ? community.id : null]));
			await optional("Owner role held by the guild owner", () =>
				assignOwnerRole(guildId, guild.owner_id, roleIds["Owner"]));
		}
	}

	const ids = {
		everyone: everyoneId,
		admin: roleIds["Admin"],
		mod: roleIds["Moderator"],
		beta: roleIds["Beta Tester"],
		muted: roleIds["Muted"],
		botRole: botManagedRole ? botManagedRole.id : null,
		// The community bot's own managed role. Matched by name because a managed
		// role is named after its application, and the name is the one thing that
		// does not need copying out of the developer portal. It is NOT in
		// LAYOUT.roles: Discord owns it, and this script never creates or moves it.
		communityBot: findCommunityBotRole(roles),
	};

	// 3. Categories and channels.
	console.log("\nChannels");
	let existingChannels = await req("GET", `/guilds/${guildId}/channels`);
	const channelIds = {};
	const special = {};

	for (const cat of LAYOUT.categories) {
		// --only: skip whole categories that don't contain the target, and never
		// re-PATCH the category that does — its own permissions are not ours to
		// restate just because a channel is being added underneath it.
		if (ONLY && !cat.channels.some((c) => c.name === ONLY)) continue;

		const foundCat = existingChannels.find(
			(c) => c.type === CATEGORY && c.name === cat.name,
		);
		const catPayload = {
			name: cat.name,
			type: CATEGORY,
			permission_overwrites: overwritesFor(cat.access, ids),
		};
		let catId = null;
		if (foundCat) {
			if (!DRY && !ONLY) await req("PATCH", `/channels/${foundCat.id}`, catPayload);
			catId = foundCat.id;
			console.log(`   cat   ${cat.name} (${ONLY ? "found, left alone" : "updated"})`);
		} else if (!DRY) {
			catId = (await req("POST", `/guilds/${guildId}/channels`, catPayload)).id;
			console.log(`   cat   ${cat.name} (created)`);
		} else {
			console.log(`   cat   ${cat.name} (would create)`);
		}

		for (const ch of cat.channels) {
			if (ONLY && ch.name !== ONLY) continue;
			const id = await ensureChannel(
				guildId, existingChannels, ch, catId, ch.access ?? cat.access, ids,
			);
			channelIds[ch.name] = id;
			if (ch.rules) special.rules = id;
			if (ch.updates) special.updates = id;
			if (ch.announcement) special.announcement = id;
			// A list, not a single slot: there are two webhook consumers now
			// (backend alerts, VPS monitor) and the old single field meant the
			// second channel to declare one silently replaced the first.
			if (ch.webhook) {
				const w = typeof ch.webhook === "string"
					? { name: ch.webhook, env: "ALERT_WEBHOOK_URL" }
					: ch.webhook;
				(special.webhooks ??= []).push({ id, ...w });
			}
			if (ch.forum) special.forumsWanted = true;
			if (ch.commandDoc) special.commandDoc = id;
		}
	}
	if (DRY) { console.log("\nDry run complete."); return; }

	if (ONLY) {
		// Guild settings, AutoMod and seeded content belong to building the
		// server, not to adding a channel to one that is already running.
		console.log(`
--only ${ONLY}: skipping server settings, AutoMod and content.`);
	}

	if (!ONLY) {
		// 4. Community mode. Unlocks Announcement channels (people can follow
		//    #announcements into their own servers), forums, and onboarding.
		console.log("\nServer settings");
		const isCommunity = (guild.features || []).includes("COMMUNITY");
		await optional("default notifications -> mentions only", () =>
			req("PATCH", `/guilds/${guildId}`, { default_message_notifications: 1 }));

		if (!isCommunity && special.rules && special.updates) {
			await optional("Community mode enabled", () =>
				req("PATCH", `/guilds/${guildId}`, {
					features: [...(guild.features || []), "COMMUNITY"],
					rules_channel_id: special.rules,
					public_updates_channel_id: special.updates,
					verification_level: 1,          // must have a verified email
					explicit_content_filter: 2,     // scan everyone's attachments
				}));
		} else if (isCommunity) {
			console.log("   ok   Community mode already on");
		}

		if (special.announcement) {
			await optional("#announcements -> Announcement channel", () =>
				req("PATCH", `/channels/${special.announcement}`, { type: ANNOUNCEMENT }));
		}
		if (forumFellBack) {
			console.log("   NOTE  a forum channel had to be created as plain text.");
			console.log("         Discord cannot convert text -> forum: delete it in the");
			console.log("         client and re-run, now that Community is enabled.");
		}
		if (communityBotMissing) {
			console.log(`   NOTE  no managed role named "${COMMUNITY_BOT_ROLE}" in this server,`);
			console.log("         so the beta-access channels were left without a grant for it.");
			console.log("         Invite the community bot, then re-run.");
			console.log("         Its role must also sit ABOVE \"Beta Tester\" or it cannot");
			console.log("         hand that role out on approval.");
		}

		// 5. AutoMod. Cheap, and it is running before the first stranger arrives
		//    rather than after.
		console.log("\nAutoMod");
		const exempt = [ids.admin, ids.mod].filter(Boolean);
		const rules = await req("GET", `/guilds/${guildId}/auto-moderation/rules`)
			.catch(() => []);
		const haveRule = (n) => rules.some((r) => r.name === n);

		if (!haveRule("Mention spam")) {
			await optional("mention-spam rule (>6 mentions blocked)", () =>
				req("POST", `/guilds/${guildId}/auto-moderation/rules`, {
					name: "Mention spam", event_type: 1, trigger_type: 5,
					trigger_metadata: { mention_total_limit: 6 },
					actions: [{ type: 1, metadata: { custom_message: "Too many mentions." } }],
					enabled: true, exempt_roles: exempt,
				}));
		}
		if (!haveRule("Spam")) {
			await optional("spam-content rule", () =>
				req("POST", `/guilds/${guildId}/auto-moderation/rules`, {
					name: "Spam", event_type: 1, trigger_type: 3,
					trigger_metadata: {}, actions: [{ type: 1 }],
					enabled: true, exempt_roles: exempt,
				}));
		}

	}

	// 6. The webhooks — the reason half of this exists.
	console.log("\nWebhooks");
	const webhookEnv = {};
	for (const w of special.webhooks ?? []) {
		if (!w.id) continue;
		const hooks = await req("GET", `/channels/${w.id}/webhooks`);
		let hook = hooks.find((h) => h.name === w.name);
		if (!hook) {
			hook = await req("POST", `/channels/${w.id}/webhooks`, { name: w.name });
			console.log(`   ok   ${w.name} created`);
		} else {
			console.log(`   ok   ${w.name} already exists, reusing`);
		}
		webhookEnv[w.env] = `https://discord.com/api/webhooks/${hook.id}/${hook.token}`;

		// Prove it end to end. The monitor OWNS its message (it edits one
		// forever), so a stray test post there would sit above the board
		// permanently — for that one, creating the hook is the whole proof.
		if (w.env === "ALERT_WEBHOOK_URL") {
			const test = await fetch(webhookEnv[w.env], {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					content: "**[TEST]** alert webhook wired up — real alerts will land here.",
				}),
			});
			console.log(`   ok   test post -> HTTP ${test.status}`);
		}
	}

	if (!ONLY) {
		// 7. Seed content.
		console.log("\nContent");
		await optional("welcome message", () => seedMessages(channelIds, guild.name));
		if (special.commandDoc) {
			await optional("#bot-commands reference", () =>
				seedCommandDoc(special.commandDoc, me.id, channelIds));
		}

	}

	// 8. Hand back the secrets via a file, not the scrollback.
	if (Object.keys(webhookEnv).length) {
		const out = path.join(__dirname, "discord-setup.local");
		// Carry over any URL this run did not regenerate. A --only run collects a
		// webhook for exactly one channel, and a plain overwrite would silently
		// drop the other one's URL from the file someone is about to copy from.
		if (fs.existsSync(out)) {
			for (const line of fs.readFileSync(out, "utf8").split(/\r?\n/)) {
				const m = line.match(/^([A-Z_]+_WEBHOOK_URL)=(.+)$/);
				if (m && !webhookEnv[m[1]]) webhookEnv[m[1]] = m[2];
			}
		}
		const lines = [
			`# Generated by ops/discord-server-setup.js — gitignored (*.local)`,
			`# Webhook URLs are credentials: anyone holding one can post to that`,
			`# channel. Move them to where they belong and delete this file.`,
			``,
		];
		if (webhookEnv.ALERT_WEBHOOK_URL) {
			lines.push(`# The stack's .env on the server, then restart the backend.`,
				`ALERT_WEBHOOK_URL=${webhookEnv.ALERT_WEBHOOK_URL}`,
				`ALERT_WEBHOOK_FORMAT=json`,
				`ALERT_WEBHOOK_MIN_SEVERITY=WARNING`, ``);
		}
		if (webhookEnv.VPS_MONITOR_WEBHOOK_URL) {
			lines.push(`# The VPS monitor's environment.`,
				`VPS_MONITOR_WEBHOOK_URL=${webhookEnv.VPS_MONITOR_WEBHOOK_URL}`, ``);
		}
		fs.writeFileSync(out, lines.join("\n"), "utf8");
		console.log(`\n   written to ops/discord-setup.local:`);
		for (const [k, v] of Object.entries(webhookEnv)) {
			console.log(`   ${k} (${v.slice(0, 45)}…)`);
		}
	}

	console.log("\nDone.");
}

if (require.main === module) {
	main().catch((e) => {
		console.error("\nFailed:", e.message);
		process.exit(1);
	});
}

// Exported so the layout and the permission math can be checked without a
// token and without touching a real server.
module.exports = {
	P, bits, overwritesFor, LAYOUT, EVERYONE_BASE, TEXT, VOICE, FORUM,
	commandDocBlocks,
};
