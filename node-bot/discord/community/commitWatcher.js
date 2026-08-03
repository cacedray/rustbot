"use strict";

const { makeLog } = require("../../util/log.js");
const {
	isRustPlusRelated,
	newCommitsSince,
	highestChangeset,
	watermarkFromMessages,
	formatCommitLine,
	chunkLines,
} = require("./commitFilter.js");

const log = makeLog("community").child("commits");

const CHANNEL = "rust-commits";
const FEED_URL = "https://commits.facepunch.com/r/rust_reboot/main?format=json";
const BRANCH_URL = "https://commits.facepunch.com/r/rust_reboot/main";

// ONE request an hour. Facepunch owe us nothing here and this repo has already been
// IP-banned once by an upstream (BattleMetrics' Cloudflare, see bm-gateway) for
// hammering a service. Hourly is plenty: staging builds land a few times a day and
// nothing here is time critical.
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
const MIN_INTERVAL_MS = 15 * 60 * 1000;

// A first poll on boot would double up with the previous container's last poll on
// every redeploy, so wait before the first fetch.
const FIRST_POLL_DELAY_MS = 60 * 1000;

const FETCH_TIMEOUT_MS = 15000;

// How far back to read the channel when recovering the watermark on boot.
const HISTORY_LOOKBACK = 50;

/**
 * Watches rust_reboot/main on commits.facepunch.com and posts new commits into a
 * staff-only channel, pinging when anything Rust+ shaped lands.
 *
 * <p>State store is the CHANNEL'S OWN HISTORY, like the release announcements and
 * beta cards: the highest `#<changeset>` already posted is the watermark. No volume,
 * no Mongo, and a redeploy cannot repost.
 *
 * <p>On a channel with no history it posts NOTHING and simply adopts the current top
 * of the feed, so first run does not dump a page of backlog into Discord.
 */
class CommitWatcher {
	constructor(client, guild, options = {}) {
		this.client = client;
		this.guild = guild;
		this.channelName = options.channelName || CHANNEL;
		// Clamped: a typo of 30 in the env must not turn into a 30-second hammer.
		this.intervalMs = Math.max(
			MIN_INTERVAL_MS,
			Number(options.intervalMs) || DEFAULT_INTERVAL_MS,
		);
		// Discord user id to ping on a Rust+ commit. Unset = post without pinging,
		// which is a working watcher rather than a broken one.
		this.pingUserId = (options.pingUserId || "").trim();
		this.channel = null;
		this.watermark = null;
		this.timer = null;
	}

	async start() {
		this.channel = this.guild.channels.cache.find(
			(c) => c.name === this.channelName && c.isTextBased?.(),
		);
		if (!this.channel) {
			log.warn(`#${this.channelName} not found, commit watcher is off (run ops/discord-server-setup.js)`);
			return false;
		}
		if (!this.pingUserId) {
			log.warn("COMMIT_WATCH_PING_USER_ID unset, Rust+ commits will post without a ping");
		}

		this.watermark = await this.readWatermark();
		log.info(
			`watching rust_reboot/main every ${Math.round(this.intervalMs / 60000)}min, ` +
				`watermark ${this.watermark === null ? "unset (will adopt on first poll)" : `#${this.watermark}`}`,
		);

		this.timer = setTimeout(() => {
			void this.poll();
			this.timer = setInterval(() => void this.poll(), this.intervalMs);
			if (typeof this.timer.unref === "function") this.timer.unref();
		}, FIRST_POLL_DELAY_MS);
		if (typeof this.timer.unref === "function") this.timer.unref();
		return true;
	}

	stop() {
		if (this.timer) {
			clearTimeout(this.timer);
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Highest changeset already in the channel, or null on an empty channel. */
	async readWatermark() {
		try {
			const messages = await this.channel.messages.fetch({ limit: HISTORY_LOOKBACK });
			return watermarkFromMessages([...messages.values()].map((m) => m.content));
		} catch (err) {
			// Better to adopt the feed head than to risk reposting a page of history.
			log.warn(`could not read channel history (${err.message}), starting from the feed head`);
			return null;
		}
	}

	async fetchCommits() {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
		try {
			const res = await fetch(FEED_URL, {
				signal: controller.signal,
				headers: {
					// Identify honestly. An anonymous scraper UA is what gets a polite
					// hourly reader mistaken for something worth blocking.
					"user-agent": "rustbot-commit-watcher (+https://rustbot.ccdray.com)",
					accept: "application/json",
				},
			});
			if (!res.ok) {
				log.warn(`commits feed answered ${res.status}`);
				return null;
			}
			const body = await res.json();
			return Array.isArray(body?.results) ? body.results : null;
		} catch (err) {
			// Network blips are expected and must never take the process down; the
			// next tick simply tries again.
			log.warn(`commits feed unreachable: ${err.message}`);
			return null;
		} finally {
			clearTimeout(timeout);
		}
	}

	async poll() {
		const results = await this.fetchCommits();
		if (!results) return;

		if (this.watermark === null) {
			// First run against an empty channel: adopt the head silently.
			this.watermark = highestChangeset(results);
			log.info(`adopted feed head #${this.watermark} without posting`);
			return;
		}

		const fresh = newCommitsSince(results, this.watermark);
		if (!fresh.length) return;

		const rustplus = fresh.filter((c) => isRustPlusRelated(c));
		const lines = fresh.map(formatCommitLine);
		const chunks = chunkLines(lines);

		try {
			for (let i = 0; i < chunks.length; i++) {
				const isFirst = i === 0;
				const header =
					isFirst && rustplus.length && this.pingUserId
						? `<@${this.pingUserId}> ${rustplus.length} Rust+ commit${rustplus.length === 1 ? "" : "s"}\n`
						: "";
				const footer = i === chunks.length - 1 ? `\n<${BRANCH_URL}>` : "";
				await this.channel.send({
					content: `${header}${chunks[i]}${footer}`,
					// Commit messages are attacker-influenced text from outside this
					// system. Without this, an @everyone in one would be relayed
					// straight into the guild by our own bot.
					allowedMentions: this.pingUserId ? { parse: [], users: [this.pingUserId] } : { parse: [] },
				});
			}
			// Only advance once the posts actually landed, so a Discord outage means
			// a retry next hour rather than a silent gap.
			this.watermark = highestChangeset(fresh);
			log.info(`posted ${fresh.length} commit(s) up to #${this.watermark}, ${rustplus.length} Rust+`);
		} catch (err) {
			log.error(`could not post commits: ${err.message}`);
		}
	}
}

module.exports = { CommitWatcher, CHANNEL, FEED_URL };
