const { makeLog } = require("../../util/log.js");

const log = makeLog("community").child("announce");

const ANNOUNCE_CHANNEL = "announcements";

/**
 * Release announcements, posted by the bot itself.
 *
 * <p>Why this exists rather than someone pasting the text in: only this process
 * holds the bot's token, so "the announcement comes from the status bot" is not
 * something that can be done from outside it. Nils' call, and it is the right one
 * — a release notice from the product's own bot beats one from a throwaway setup
 * app or from a person's account.
 *
 * <p>Each entry posts ONCE, ever. The idempotency key is the first line: a
 * re-deploy, a crash loop or a gateway reconnect must not produce a second copy,
 * and there is no state on disk, so the channel's own history is the record —
 * the same approach the beta-access cards and the request post use.
 *
 * <p>Editing the body of an already-posted version updates the existing message
 * in place rather than adding a new one, so fixing a typo is a redeploy.
 */
const RELEASES = [
	{
		version: "v0.2.0",
		// Nils' wording, kept verbatim. The heading is the idempotency key, so
		// changing it would repost rather than edit.
		body: [
			"## v0.2.0 is live",
			"",
			"**Invites are links now.** Open the link, sign in through Steam, pick a username. That's it.",
			"",
			"**You can ask for beta access here.** New channel: <#1532144391303594014>. React to the post. If you're approved, your sign-up link arrives as a DM.",
			"",
			"**Sign-up is Steam only.** Existing password accounts still sign in normally, but new accounts go through Steam.",
		].join("\n"),
	},
	{
		version: "v0.3.0",
		// Nils' wording, kept verbatim, only the Discord formatting added. The
		// heading is the idempotency key, so changing it would repost rather
		// than edit.
		body: [
			"## v0.3.0 is live",
			"",
			"**New on the dashboard map**",
			"",
			"**Node heatmap.** Where ore actually spawns, drawn as a density map. Toggle it in the layer bar.",
			"",
			"**Water wells and god rocks.** Two new layers, one toggle each. Both off by default.",
			"",
			"Map images and overlays are now cached, so after the first load they appear straight away.",
			"",
			"**New in game**",
			"",
			"`!translate <lang> <text>`. The source language is detected for you.",
		].join("\n"),
	},
	{
		version: "v0.4.0",
		// Nils' wording, kept verbatim, only the Discord formatting added. The
		// heading is the idempotency key, so changing it would repost rather
		// than edit.
		body: [
			"## v0.4.0 is live",
			"",
			"**Four bots running at once.** You can now have 4 bots connected at the same time. Pair as many servers as you like.",
			"",
			"**A real front page.** rustbot.ccdray.com now opens on a page that shows the product instead of the sign-in form.",
		].join("\n"),
	},
	{
		version: "v0.5.0",
		// Nils' wording, kept verbatim, only the Discord formatting added. The
		// heading is the idempotency key, so changing it would repost rather
		// than edit.
		body: [
			"## Rustbot v0.5.0 is live",
			"",
			"**Improved FCM connection handler.**",
			"",
			"rustbot.ccdray.com had a single page. It now has nine, including a full command reference you can read without signing in:",
			"",
			"https://rustbot.ccdray.com/rust-plus-bot-commands",
			"",
			"There are also pages for shop prices, heli and cargo timers, upkeep alerts, player tracking and the live map.",
		].join("\n"),
	},
	{
		version: "v0.5.3",
		// Nils' wording, kept verbatim, only the Discord formatting added. The
		// heading is the idempotency key, so changing it would repost rather
		// than edit.
		body: [
			"## Rustbot v0.5.3 is live",
			"",
			"**Custom Extension download to version 1.4**",
			"",
			"**Fixed routing issue on /login**",
		].join("\n"),
	},
	{
		version: "v0.9.0",
		// Approved wording 2026-08-18. The heading is the idempotency key, so
		// changing it would repost rather than edit.
		body: [
			"## Rustbot v0.9.0 is live",
			"",
			"**Friends and command trust.**",
			"",
			"Not everyone in team chat can run the bot any more. !pop, !time, !wipe and !help stay open. Tracking and switches need the owner's trust.",
			"",
			"Trust a teammate with !trust or !admin (every server you run, survives wipes), for this wipe with !auth, or add them as a friend on the dashboard. Friends you accept are trusted automatically. Unfriending does not drop trust.",
			"",
			"An admin can !auth teammates and start or stop your bots from a dashboard they can already see. Once a friend, a trusted player, or an admin has been on that bot's team, they keep that dashboard even if they get kicked for space or a new team forms. Someone you only !auth sees it while they are on that team, and loses it when they leave.",
			"",
			"Ordinary Discord commands are unchanged: they follow who can post in the bound channel.",
			"",
			"https://rustbot.ccdray.com/rust-team-friends",
		].join("\n"),
	},
];

/** The line both the post and the lookup agree on. */
const keyLine = (body) => body.split("\n")[0].trim();

class Announcements {
	constructor(client, guild) {
		this.client = client;
		this.guild = guild;
	}

	async run(releases = RELEASES) {
		const channel = this.guild.channels.cache.find(
			(c) => c.name === ANNOUNCE_CHANNEL && c.isTextBased && c.isTextBased(),
		);
		if (!channel) {
			log.warn(`no #${ANNOUNCE_CHANNEL} channel, nothing announced`);
			return;
		}

		// Read the history ONCE, and treat a failed read as "already posted".
		// Getting this backwards is the only way this class can spam a public
		// channel, so the unsafe direction is the one that must never be the
		// fallback. A rate limit or a missing permission means we do nothing.
		let existing;
		try {
			existing = await channel.messages.fetch({ limit: 100 });
		} catch (err) {
			log.warn(`could not read #${ANNOUNCE_CHANNEL} (${err.message}), announcing nothing`);
			return;
		}

		for (const release of releases) {
			try {
				await this.post(channel, existing, release);
			} catch (err) {
				log.warn(`${release.version} announcement failed: ${err.message}`);
			}
		}
	}

	async post(channel, existing, { version, body }) {
		const key = keyLine(body);
		const mine = existing.find(
			(m) => m.author.id === this.client.user.id && keyLine(m.content || "") === key,
		);

		if (mine) {
			if ((mine.content || "").trim() === body.trim()) {
				log.info(`${version} already announced, unchanged`);
				return;
			}
			await mine.edit({ content: body });
			log.info(`${version} announcement updated in place`);
			return;
		}

		const sent = await channel.send({ content: body });
		log.info(`${version} announced in #${channel.name}`);

		// #announcements is an Announcement channel so other servers can follow it,
		// and a follower receives nothing until the message is PUBLISHED. Best
		// effort: the announcement itself is already delivered locally, and the
		// crosspost quota (10/hour) is not worth failing a release over.
		try {
			await sent.crosspost();
			log.info(`${version} published to followers`);
		} catch (err) {
			log.info(`not published (${err.message}), the message itself is posted`);
		}
	}
}

module.exports = { Announcements, RELEASES, keyLine };
