const { ActivityType } = require("discord.js");
const { makeLog } = require("../../util/log.js");

const log = makeLog("community").child("presence");

// Discord caps an activity string at 128 characters.
const MAX_TEXT = 120;

/**
 * The status light in the community server's member list.
 *
 * <p>Three colours, and which one shows is decided by the backend's ALERT TABLE
 * rather than by the raw numbers. That is not an implementation detail, it is the
 * point: every condition in the backend's HealthMonitor carries a grace period
 * sized for normal events, because the game servers reboot daily and take every
 * bot with them. A light wired straight to "are all bots connected" would go red
 * every single day for something nobody needs to look at, and a light that cries
 * wolf daily is one people stop seeing within a month.
 *
 * <p>So: green when nothing has outlived its grace, yellow for a warning, red for
 * a critical one or for a backend that cannot be reached at all. The last of those
 * is the case that matters most and the one a status page hosted on the same box
 * would get wrong.
 */
class StatusPresence {
	constructor(client, backend, { intervalMs = 60000 } = {}) {
		this.client = client;
		this.backend = backend;
		this.intervalMs = intervalMs;
		this.timer = null;
		this.lastRendered = null;
	}

	start() {
		// Immediately, then on the interval: a redeploy should not leave the light
		// showing whatever it defaulted to for a whole minute.
		void this.tick();
		this.timer = setInterval(() => void this.tick(), this.intervalMs);
		log.info(`status presence every ${Math.round(this.intervalMs / 1000)}s`);
	}

	stop() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	async tick() {
		let view;
		try {
			view = describe(await this.backend.health());
		} catch (err) {
			// The backend being unreachable IS the status, not an error to swallow.
			view = { status: "dnd", text: "backend unreachable" };
			log.debug(`health poll failed: ${err.message}`);
		}
		this.apply(view);
	}

	apply({ status, text }) {
		const rendered = `${status}|${text}`;
		// Presence updates are gateway-rate-limited (5 per 20s) and most ticks
		// change nothing, so an unchanged light is left alone.
		if (rendered === this.lastRendered) return;
		if (!this.client.isReady()) return;

		try {
			this.client.user.setPresence({
				status,
				activities: [
					{
						// Custom activities render `state`; some surfaces show `name`.
						// Both carry the same string so it reads correctly either way.
						name: text,
						state: text,
						type: ActivityType.Custom,
					},
				],
			});
			this.lastRendered = rendered;
			log.info(`status -> ${status}: ${text}`);
		} catch (err) {
			log.warn(`could not set presence: ${err.message}`);
		}
	}
}

/** Turn a /system/health body into a colour and one line of text. */
function describe(health) {
	const verdict = health && health.status ? health.status : "unknown";

	if (verdict === "unknown") {
		// The monitor's first pass is a full interval after the backend boots.
		return { status: "idle", text: "starting up" };
	}

	if (verdict === "ok") {
		return { status: "online", text: "service live" };
	}

	const worst = worstAlert(health);
	return {
		status: verdict === "outage" ? "dnd" : "idle",
		text: clamp(redactCounts(worst) || (verdict === "outage" ? "service outage" : "service degraded")),
	};
}

/**
 * Strip quantities out of anything shown on the PUBLIC status light.
 *
 * This surface sits in a community Discord that anyone can join, and the numbers
 * that reach it are business metrics, not diagnostics: how many servers we run
 * (so, roughly, how many users) and how many have linked Rust+. The
 * healthy line used to append "· 3 bots" outright, and two backend alert titles
 * still carry counts of their own ("3 of 12 bots are disconnected", "4 of 9 push
 * listeners are running"), so removing only the suffix would have leaked the same
 * fact the moment anything went wrong.
 *
 * Redacted HERE rather than in the backend on purpose: the same alert titles go
 * to the ops webhook, the admin console and /system/health, where the counts are
 * the whole point. This is the one public consumer.
 */
function redactCounts(text) {
	if (!text) return text;
	return String(text)
		.replace(/\b\d+\s+of\s+\d+\b/g, "some")
		.replace(/\b\d+\b/g, "some");
}

/** The loudest thing wrong, preferring CRITICAL over WARNING. */
function worstAlert(health) {
	const alerts = Array.isArray(health.alerts) ? health.alerts : [];
	if (!alerts.length) return null;
	const critical = alerts.find((a) => a.severity === "CRITICAL");
	const pick = critical || alerts[0];
	return pick.title || null;
}

function clamp(text) {
	return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

module.exports = { StatusPresence, describe, redactCounts };
