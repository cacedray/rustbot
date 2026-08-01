const { EmbedBuilder, PermissionFlagsBits } = require("discord.js");
const { makeLog } = require("../../util/log.js");

const log = makeLog("community").child("beta");

const REQUEST_EMOJI = "✅";
const APPROVE_EMOJI = "✅";
const DENY_EMOJI = "❌";

// Channel and role names, matching the LAYOUT in ops/discord-server-setup.js.
// Resolved by name rather than by id so the only thing this process needs in its
// environment is a token: the setup script is idempotent and owns the names, and
// a copied id is one more thing that can be pasted wrong.
const REQUEST_CHANNEL = "request-beta-access";
const REVIEW_CHANNEL = "beta-requests";
const BETA_ROLE = "Beta Tester";

// Markers that let a restart find our own messages again with no state on disk.
// The review footer carries the requester's id and the card's state, so the
// message IS the record: a redeploy mid-queue loses nothing, which is the same
// reason the in-game status panel is re-found from the channel's pins.
const REQUEST_TAG = "rustbot-beta-request";
const REVIEW_TAG = "rustbot-beta-review";
const STATE_OPEN = "open";
const STATE_APPROVED = "approved";
const STATE_DENIED = "denied";

const COLOR_BRAND = 0xcd412b;
const COLOR_PENDING = 0xe8a33d;
const COLOR_APPROVED = 0x3ba55c;
const COLOR_DENIED = 0x8a8580;

/**
 * Must match INVITE_PARAM in web/src/services/invite.ts. The web app reads the
 * code out of this query parameter, stashes it across the Steam round trip and
 * prefills it, so the invited person only signs in through Steam.
 */
const inviteLink = (appUrl, code) =>
	`${appUrl.replace(/\/+$/, "")}/login?invite=${encodeURIComponent(code)}`;

const label = (user) => `${user.username} (${user.id})`;

/**
 * Whether someone may approve a request.
 *
 * <p>The review channel is staff-only by construction, so being able to see it is
 * already the gate. This is the belt: a channel whose overwrites get widened by
 * accident must not silently turn every member into an approver. Moderator in the
 * server layout holds KickMembers but NOT ManageGuild, so all three count.
 */
const canReview = (member) =>
	member.permissions.has(PermissionFlagsBits.Administrator) ||
	member.permissions.has(PermissionFlagsBits.ManageGuild) ||
	member.permissions.has(PermissionFlagsBits.KickMembers);

class BetaAccess {
	constructor(client, backend, { guildId, appUrl }) {
		this.client = client;
		this.backend = backend;
		this.guildId = guildId;
		this.appUrl = appUrl;

		this.guild = null;
		this.requestChannel = null;
		this.reviewChannel = null;
		this.betaRole = null;
		this.requestMessage = null;

		/** requester id -> review card id, for the "one open request each" rule. */
		this.pending = new Map();
		/** card ids being acted on, so two staff clicking at once cannot double-mint. */
		this.inFlight = new Set();
		/**
		 * Requester ids with a handleRequest in flight. The `pending` check alone
		 * could not hold the line: five Discord round trips run before
		 * `pending.set`, so every click inside that ~1-2s window saw an empty map
		 * and minted its own card.
		 */
		this.inFlightRequests = new Set();
		/** requester id -> when their last request was accepted. */
		this.lastRequestAt = new Map();
	}

	async start() {
		this.guild = await this.resolveGuild();
		if (!this.guild) return false;

		await this.guild.channels.fetch();
		await this.guild.roles.fetch();

		this.requestChannel = this.findChannel(REQUEST_CHANNEL);
		this.reviewChannel = this.findChannel(REVIEW_CHANNEL);
		this.betaRole = this.guild.roles.cache.find((r) => r.name === BETA_ROLE) || null;

		if (!this.requestChannel || !this.reviewChannel) {
			log.warn(
				`beta access off: need #${REQUEST_CHANNEL} and #${REVIEW_CHANNEL} in ` +
					`"${this.guild.name}". Run ops/discord-server-setup.js to create them.`,
			);
			return false;
		}
		if (!this.betaRole) {
			// Not fatal: the link is what admits someone, the role only opens the
			// BETA category.
			log.warn(`no "${BETA_ROLE}" role found, approvals will send the link without it`);
		}

		await this.ensureRequestPost();
		await this.loadPending();

		this.client.on("messageReactionAdd", (reaction, user) => {
			this.onReaction(reaction, user).catch((err) =>
				log.warn(`reaction handling failed: ${err.message}`),
			);
		});

		log.info(
			`beta access ready in "${this.guild.name}": #${this.requestChannel.name} -> ` +
				`#${this.reviewChannel.name}, ${this.pending.size} request(s) already open`,
		);
		return true;
	}

	async resolveGuild() {
		if (this.guildId) {
			const guild = await this.client.guilds.fetch(this.guildId).catch(() => null);
			if (!guild) log.warn(`COMMUNITY_GUILD_ID ${this.guildId} is not a guild this bot is in`);
			return guild;
		}
		// This app belongs in exactly one server, so inferring it is safe and saves
		// an env var. Refuse to guess when there is more than one.
		const guilds = await this.client.guilds.fetch();
		if (guilds.size === 1) return this.client.guilds.fetch(guilds.firstKey());
		log.warn(
			`bot is in ${guilds.size} guilds, set COMMUNITY_GUILD_ID to say which one is the community server`,
		);
		return null;
	}

	findChannel(name) {
		const channel = this.guild.channels.cache.find(
			(c) => c.name === name && c.isTextBased && c.isTextBased(),
		);
		return channel || null;
	}

	/**
	 * Put the "react to request" post in place, editing our existing one rather
	 * than adding a second copy. Same contract as the command reference the setup
	 * script seeds: re-running is free and notifies nobody.
	 */
	async ensureRequestPost() {
		const embed = new EmbedBuilder()
			.setColor(COLOR_BRAND)
			.setTitle("Request beta access")
			.setDescription(
				"Rustbot is in closed beta, so sign-ups are invite only.\n\n" +
					`React with ${REQUEST_EMOJI} below to put your name in.\n\n` +
					"If you are approved, your one-time sign-up link arrives as a direct " +
					"message, so make sure DMs from server members are open. The link works " +
					"once and expires after 24 hours.",
			)
			.setFooter({ text: REQUEST_TAG });

		const recent = await this.requestChannel.messages.fetch({ limit: 50 });
		const existing = recent.find(
			(m) =>
				m.author.id === this.client.user.id &&
				m.embeds[0]?.footer?.text === REQUEST_TAG,
		);

		if (existing) {
			await existing.edit({ embeds: [embed] });
			this.requestMessage = existing;
			log.info("request post updated in place");
		} else {
			this.requestMessage = await this.requestChannel.send({ embeds: [embed] });
			log.info("request post created");
		}

		// Our own reaction is the button people click.
		await this.requestMessage.react(REQUEST_EMOJI).catch((err) =>
			log.warn(`could not add the ${REQUEST_EMOJI} reaction: ${err.message}`),
		);
	}

	/** Rebuild the open-request index from the review channel itself. */
	async loadPending() {
		const recent = await this.reviewChannel.messages.fetch({ limit: 100 });
		for (const message of recent.values()) {
			const card = parseCard(message, this.client.user.id);
			if (card && card.state === STATE_OPEN) this.pending.set(card.userId, message.id);
		}
	}

	async onReaction(reaction, user) {
		if (user.bot) return;
		if (reaction.partial) await reaction.fetch();
		if (reaction.message.partial) await reaction.message.fetch();

		const message = reaction.message;
		const emoji = reaction.emoji.name;

		if (this.requestMessage && message.id === this.requestMessage.id) {
			if (emoji === REQUEST_EMOJI) await this.handleRequest(reaction, user);
			return;
		}

		if (
			message.channelId === this.reviewChannel.id &&
			(emoji === APPROVE_EMOJI || emoji === DENY_EMOJI)
		) {
			await this.handleReview(reaction, user, emoji === APPROVE_EMOJI);
		}
	}

	// #request-beta-access is visible to @everyone with ADD_REACTIONS and the
	// server is joinable from the public invite, and clearing the reaction (below)
	// is what lets somebody ask again after a denial — so re-adding the emoji is
	// always possible and always emits a fresh event. One request per member per
	// this long; anything faster is a click loop, not a person.
	static REQUEST_COOLDOWN_MS = 10 * 60 * 1000;

	async handleRequest(reaction, user) {
		// FIRST, before any await. handleRequest runs five Discord round trips
		// before it reaches `pending.set`, and `pending` was the only duplicate
		// check — so N clicks inside that window each saw an empty map and each
		// posted a card with two bot reactions into the staff channel. A member
		// clicking for a minute produced dozens, three API writes apiece on the
		// community bot's shared rate limit, and `pending` kept only the last id
		// so the duplicate guard stayed wrong for that user afterwards. The
		// review path has had this guard since it was written; requests did not.
		if (this.inFlightRequests.has(user.id)) return;
		this.inFlightRequests.add(user.id);
		try {
			await this.requestOnce(reaction, user);
		} finally {
			this.inFlightRequests.delete(user.id);
		}
	}

	async requestOnce(reaction, user) {
		// Clearing the reaction keeps the post at a clean count of one AND is what
		// lets somebody ask again later: a reaction they cannot re-add would make
		// every denial permanent.
		await reaction.users.remove(user.id).catch((err) =>
			log.warn(`could not clear a reaction (needs Manage Messages): ${err.message}`),
		);

		const since = Date.now() - (this.lastRequestAt.get(user.id) || 0);
		if (since < BetaAccess.REQUEST_COOLDOWN_MS) {
			log.info(`request from ${label(user)} ignored, still inside the cooldown`);
			await tellUser(
				user,
				"You asked recently. Give the team a little while before asking again.",
			);
			return;
		}

		if (this.pending.has(user.id)) {
			log.info(`duplicate request from ${label(user)}, already queued`);
			await tellUser(
				user,
				"Your beta request is already in the queue. Someone will get to it.",
			);
			return;
		}

		const member = await this.guild.members.fetch(user.id).catch(() => null);
		if (member && this.betaRole && member.roles.cache.has(this.betaRole.id)) {
			await tellUser(user, "You already have beta access.");
			return;
		}

		const embed = new EmbedBuilder()
			.setColor(COLOR_PENDING)
			.setTitle("Beta access request")
			.setDescription(`<@${user.id}> asked for beta access.`)
			.addFields(
				{ name: "Discord", value: label(user) },
				{
					name: "Account created",
					value: user.createdTimestamp
						? `<t:${Math.floor(user.createdTimestamp / 1000)}:R>`
						: "unknown",
					inline: true,
				},
				{
					name: "Joined server",
					value: member?.joinedTimestamp
						? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`
						: "unknown",
					inline: true,
				},
				{ name: "Status", value: `Pending. ${APPROVE_EMOJI} approve, ${DENY_EMOJI} deny.` },
			)
			.setFooter({ text: footerFor(user.id, STATE_OPEN) });

		// Stamped BEFORE the send: the cooldown has to start when the request is
		// accepted, not when Discord finishes acknowledging three writes.
		this.lastRequestAt.set(user.id, Date.now());
		const card = await this.reviewChannel.send({ embeds: [embed] });
		await card.react(APPROVE_EMOJI);
		await card.react(DENY_EMOJI);
		this.pending.set(user.id, card.id);
		log.info(`beta request from ${label(user)} queued`);
	}

	async handleReview(reaction, staffUser, approve) {
		const message = reaction.message;
		if (this.inFlight.has(message.id)) return;

		const card = parseCard(message, this.client.user.id);
		if (!card || card.state !== STATE_OPEN) return;

		const staff = await this.guild.members.fetch(staffUser.id).catch(() => null);
		if (!staff || !canReview(staff)) {
			log.warn(`${label(staffUser)} tried to review a request without the permission`);
			await reaction.users.remove(staffUser.id).catch(() => {});
			return;
		}

		this.inFlight.add(message.id);
		try {
			const settled = approve
				? await this.approve(message, card.userId, staff)
				: await this.deny(message, card.userId, staff);
			// A retryable failure leaves the card open and takes the click back, so
			// the same reaction fires an event again once the cause is fixed.
			if (!settled) await reaction.users.remove(staffUser.id).catch(() => {});
		} finally {
			this.inFlight.delete(message.id);
		}
	}

	/** @returns true when the request is settled, false when it should be retried. */
	async approve(card, userId, staff) {
		const target = await this.client.users.fetch(userId).catch(() => null);
		if (!target) {
			this.pending.delete(userId);
			await this.setState(card, STATE_DENIED, "That Discord account no longer exists.", COLOR_DENIED);
			return true;
		}

		let code;
		try {
			// Minted at APPROVAL, never at request time: the code lives 24 hours, and
			// a queue that sat overnight would otherwise hand out dead links.
			code = await this.backend.mintInvite(`discord:${target.username}:${target.id}`);
		} catch (err) {
			log.warn(`mint failed for ${label(target)}: ${err.message}`);
			await this.setState(
				card,
				STATE_OPEN,
				`Could not mint an invite (${err.message}). React ${APPROVE_EMOJI} again to retry.`,
				COLOR_PENDING,
			);
			return false;
		}

		const link = inviteLink(this.appUrl, code);
		const sent = await tellUser(
			target,
			"Here is your one-time sign-up link for Rustbot:\n\n" +
				`${link}\n\n` +
				"It works once and expires in 24 hours. Open it, sign in through Steam, " +
				"pick a username, and that's it.\n\n" +
				"If you have trouble following the steps, ask in #support.",
		);

		if (!sent) {
			// Deliberately NOT posting the code in the channel instead. The request
			// stays open, so once they open their DMs a second click delivers it, and
			// the unused code simply expires.
			log.warn(`could not DM ${label(target)}, leaving the request open`);
			await this.setState(
				card,
				STATE_OPEN,
				`Could not DM <@${userId}>. Ask them to allow direct messages from server ` +
					`members, then react ${APPROVE_EMOJI} again.`,
				COLOR_PENDING,
			);
			return false;
		}

		let note = "";
		if (this.betaRole) {
			const member = await this.guild.members.fetch(userId).catch(() => null);
			if (!member) {
				note = " They have left the server, so no role was given.";
			} else {
				try {
					await member.roles.add(this.betaRole);
				} catch (err) {
					// Almost always the role hierarchy: a bot cannot hand out a role
					// that sits above its own, and Administrator does not bypass it.
					note = ` Could not grant ${BETA_ROLE}: ${err.message}`;
					log.warn(
						`role grant failed for ${label(target)}: ${err.message}. ` +
							`The bot's own role must sit ABOVE "${BETA_ROLE}".`,
					);
				}
			}
		}

		this.pending.delete(userId);
		await this.setState(
			card,
			STATE_APPROVED,
			`Approved by ${staff.user.username}, link sent.${note}`,
			COLOR_APPROVED,
		);
		log.info(`approved ${label(target)} (by ${label(staff.user)})`);
		return true;
	}

	async deny(card, userId, staff) {
		this.pending.delete(userId);
		await this.setState(card, STATE_DENIED, `Denied by ${staff.user.username}.`, COLOR_DENIED);
		log.info(`denied ${userId} (by ${label(staff.user)})`);
		return true;
	}

	/** Rewrite the card's Status field and footer state, keeping everything else. */
	async setState(card, state, statusText, color) {
		const source = card.embeds[0];
		const parsed = parseCard(card, this.client.user.id);
		const fields = (source.fields || []).filter((f) => f.name !== "Status");
		fields.push({ name: "Status", value: statusText });

		const embed = EmbedBuilder.from(source)
			.setColor(color)
			.setFields(fields)
			.setFooter({ text: footerFor(parsed ? parsed.userId : "unknown", state) });

		await card.edit({ embeds: [embed] });
	}
}

const footerFor = (userId, state) => `${REVIEW_TAG} · ${userId} · ${state}`;

/** Read our own machine-readable footer back off a review card. */
function parseCard(message, selfId) {
	if (message.author?.id !== selfId) return null;
	const footer = message.embeds[0]?.footer?.text || "";
	if (!footer.startsWith(REVIEW_TAG)) return null;
	const parts = footer.split("·").map((p) => p.trim());
	if (parts.length < 3) return null;
	return { userId: parts[1], state: parts[2] };
}

/** @returns whether the DM actually went out. Closed DMs are normal, not an error. */
async function tellUser(user, content) {
	try {
		await user.send({ content });
		return true;
	} catch {
		return false;
	}
}

module.exports = { BetaAccess, inviteLink, parseCard, canReview };
