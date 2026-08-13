const { ActivityType } = require("discord.js");
const { makeLog } = require("../../util/log.js");

const log = makeLog("community").child("presence");

/**
 * The status light in the community server's member list.
 *
 * <p>The public light is BINARY on purpose: green while the service is live,
 * red when the backend declares an outage or cannot be reached at all (plus a
 * yellow boot state before the monitor's first pass). It answers "is Rustbot
 * up" and nothing else.
 *
 * <p>Backend WARNINGs never move it. They are fleet diagnostics — a game
 * server rebooting with its bots, a degraded dependency — and they belong to
 * the ops webhook and the admin panel. This surface sits in a Discord anyone
 * can join, and even a digit-redacted alert title ("some bots are
 * disconnected") tells a stranger how the fleet is doing; the light used to
 * relay exactly that and the per-bot story leaked with it.
 *
 * <p>The outage verdict is still the backend's grace-filtered ALERT TABLE, not
 * raw numbers: every condition in HealthMonitor outlives a grace period sized
 * for normal events (the daily game-server reboot takes every bot with it), so
 * red means broken, not busy.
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
			// Same public wording as an outage — naming the internal component is
			// for this log line, not for a stranger's member list.
			view = { status: "dnd", text: "service down" };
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

	// Binary: an outage is the backend's own verdict that the service as a
	// whole is broken; everything short of it (ok, degraded) reads as live.
	// Alert titles never reach this surface — see the class doc.
	if (verdict === "outage") {
		return { status: "dnd", text: "service down" };
	}

	return { status: "online", text: "service live" };
}

module.exports = { StatusPresence, describe };
