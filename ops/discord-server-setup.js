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
// Edit this and re-run. `access` picks a permission preset (see overwritesFor).
const BRAND = 0xcd412b; // the web UI's accent

const LAYOUT = {
	roles: [
		// Created top-down: each new role lands just above @everyone, so the
		// LAST one here ends up lowest. Keep Muted last.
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
					name: "announcements",
					topic: "Releases, downtime notices, wipe-day news. Follow this channel to get it in your own server.",
					announcement: true, // converted to an Announcement channel once Community is on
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
				{ name: "bot-commands", topic: "Try the bot's slash commands in here so the other channels stay readable." },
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
					name: "alerts",
					topic: "Automated alerts from the backend health monitor. ALERT_WEBHOOK_URL points here.",
					webhook: "Rustbot Alerts", // the ALERT_WEBHOOK_URL destination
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
function overwritesFor(access, ids) {
	const { everyone, admin, mod, beta, muted, botRole } = ids;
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
async function orderRoles(guildId, roleIds, botTop) {
	const names = LAYOUT.roles.map((r) => r.name).filter((n) => roleIds[n]);
	const top = botTop - 1; // strictly below the bot: a tie is not enough
	if (top < names.length) {
		throw new Error(
			`bot's role is at position ${botTop}, leaving room for ${Math.max(0, top)} ` +
			`of ${names.length} roles below it — drag it to the TOP of ` +
			`Server Settings -> Roles and re-run`,
		);
	}
	const payload = names.map((name, i) => ({ id: roleIds[name], position: top - i }));
	await req("PATCH", `/guilds/${guildId}/roles`, payload);
}

// Set when a forum channel had to be created as plain text instead.
let forumFellBack = false;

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
		permission_overwrites: overwritesFor(access, ids),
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
	console.log("\nRoles");
	if (!DRY) {
		await req("PATCH", `/guilds/${guildId}/roles/${everyoneId}`,
			{ permissions: str(EVERYONE_BASE) });
	}
	console.log("   role  @everyone (baseline set — no @everyone pings, no TTS)");
	const roleIds = await ensureRoles(guildId, roles, botTop);
	if (!DRY) {
		await optional("hierarchy ordered directly below the bot's role", () =>
			orderRoles(guildId, roleIds, botTop));
	}

	const ids = {
		everyone: everyoneId,
		admin: roleIds["Admin"],
		mod: roleIds["Moderator"],
		beta: roleIds["Beta Tester"],
		muted: roleIds["Muted"],
		botRole: botManagedRole ? botManagedRole.id : null,
	};

	// 3. Categories and channels.
	console.log("\nChannels");
	let existingChannels = await req("GET", `/guilds/${guildId}/channels`);
	const channelIds = {};
	const special = {};

	for (const cat of LAYOUT.categories) {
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
			if (!DRY) await req("PATCH", `/channels/${foundCat.id}`, catPayload);
			catId = foundCat.id;
			console.log(`   cat   ${cat.name} (updated)`);
		} else if (!DRY) {
			catId = (await req("POST", `/guilds/${guildId}/channels`, catPayload)).id;
			console.log(`   cat   ${cat.name} (created)`);
		} else {
			console.log(`   cat   ${cat.name} (would create)`);
		}

		for (const ch of cat.channels) {
			const id = await ensureChannel(
				guildId, existingChannels, ch, catId, cat.access, ids,
			);
			channelIds[ch.name] = id;
			if (ch.rules) special.rules = id;
			if (ch.updates) special.updates = id;
			if (ch.announcement) special.announcement = id;
			if (ch.webhook) special.webhook = { id, name: ch.webhook };
			if (ch.forum) special.forumsWanted = true;
		}
	}
	if (DRY) { console.log("\nDry run complete."); return; }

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

	// 6. The alert webhook — the reason half of this exists.
	console.log("\nAlert webhook");
	let webhookUrl = null;
	if (special.webhook && special.webhook.id) {
		const hooks = await req("GET", `/channels/${special.webhook.id}/webhooks`);
		let hook = hooks.find((h) => h.name === special.webhook.name);
		if (!hook) {
			hook = await req("POST", `/channels/${special.webhook.id}/webhooks`,
				{ name: special.webhook.name });
			console.log("   ok   created");
		} else {
			console.log("   ok   already exists, reusing");
		}
		webhookUrl = `https://discord.com/api/webhooks/${hook.id}/${hook.token}`;

		// Prove it end to end, in exactly the shape WebhookAlertSink sends.
		const test = await fetch(webhookUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				content: "**[TEST]** alert webhook wired up — real alerts will land here.",
			}),
		});
		console.log(`   ok   test post -> HTTP ${test.status}`);
	}

	// 7. Seed content.
	console.log("\nContent");
	await optional("welcome message", () => seedMessages(channelIds, guild.name));

	// 8. Hand back the secret via a file, not the scrollback.
	if (webhookUrl) {
		const out = path.join(__dirname, "discord-setup.local");
		fs.writeFileSync(out,
			`# Generated by ops/discord-server-setup.js — gitignored (*.local)\n` +
			`# Put this in the stack's .env on the server, then restart the backend.\n` +
			`ALERT_WEBHOOK_URL=${webhookUrl}\n` +
			`ALERT_WEBHOOK_FORMAT=json\n` +
			`ALERT_WEBHOOK_MIN_SEVERITY=WARNING\n`, "utf8");
		const masked = webhookUrl.slice(0, 45) + "…";
		console.log(`\n   ALERT_WEBHOOK_URL written to ops/discord-setup.local`);
		console.log(`   (${masked})`);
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
module.exports = { P, bits, overwritesFor, LAYOUT, EVERYONE_BASE, TEXT, VOICE, FORUM };
