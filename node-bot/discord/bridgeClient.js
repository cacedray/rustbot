const { makeLog } = require("../util/log.js");
const { HEADER } = require("../util/controlKey.js");

const log = makeLog("bridge");

// Posts this process's Discord output to the bridge container.
//
// ORDERING IS THE WHOLE POINT OF THE QUEUE. In-process, every send went through
// discord.js, whose per-route rate-limit bucket serialises same-channel sends —
// team chat arrived in Discord in the order it happened, for free. Plain HTTP
// has no such property: fire five mirrored lines at once and they land in
// whatever order the event loop and the network settle on. Mirrored team chat
// arriving shuffled is subtly wrong in a way nobody reports as a bug, so each
// channel gets a FIFO promise chain and sends wait their turn.
//
// The queue is bounded. A dead bridge with an unbounded chain is a memory leak
// in the process that must not leak, so past MAX_QUEUED a channel starts
// dropping (loudly) instead of growing.
const MAX_QUEUED = 50;
const TIMEOUT_MS = 8000;

class BridgeClient {
	constructor(baseUrl, controlKey) {
		this.baseUrl = (baseUrl || "").replace(/\/$/, "");
		this.controlKey = controlKey;
		// channelId -> tail of that channel's send chain
		this.chains = new Map();
		this.queued = new Map();
		// What getRuntimeStats reports. Starts null = "nothing tried yet", which
		// reads differently from false = "tried and failed".
		this.lastOk = null;
	}

	get enabled() {
		return !!this.baseUrl;
	}

	// Serialised per channel, never rejects: Discord delivery has always been
	// best-effort here (DiscordBot swallowed every send error), and a rejected
	// promise reaching a caller that never awaited it would be fatal now that
	// unhandledRejection kills the process.
	post(channelId, path, body) {
		if (!this.enabled || !channelId) return Promise.resolve(false);

		const depth = this.queued.get(channelId) || 0;
		if (depth >= MAX_QUEUED) {
			log.warn(`bridge queue full for channel ${channelId} (${depth}), dropping ${path}`);
			return Promise.resolve(false);
		}
		this.queued.set(channelId, depth + 1);

		const prev = this.chains.get(channelId) || Promise.resolve();
		const next = prev
			.catch(() => {})
			.then(() => this.send(path, body))
			.finally(() => {
				const left = (this.queued.get(channelId) || 1) - 1;
				if (left <= 0) {
					this.queued.delete(channelId);
					// Only drop the chain when this was the last one queued, or a
					// later send could jump ahead of one still in flight.
					if (this.chains.get(channelId) === next) this.chains.delete(channelId);
				} else {
					this.queued.set(channelId, left);
				}
			});

		this.chains.set(channelId, next);
		return next;
	}

	async send(path, body) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
		try {
			const res = await fetch(`${this.baseUrl}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", [HEADER]: this.controlKey },
				body: JSON.stringify(body),
				signal: ctrl.signal,
			});
			this.lastOk = res.ok;
			if (!res.ok) log.warn(`bridge ${path} answered HTTP ${res.status}`);
			return res.ok;
		} catch (err) {
			this.lastOk = false;
			log.warn(`bridge ${path} failed: ${err && err.message}`);
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	// Named exactly as DiscordBot's method was, so BotManager.setDiscord takes
	// this in the old one's place and the two call sites there do not change.
	sendMessageToBoundChannel(channelId, message) {
		return this.post(channelId, "/discord/send", { channelId, text: message });
	}

	updateStatusPanel(channelId, embed) {
		return this.post(channelId, "/discord/panel", { channelId, embed });
	}

	// Shape kept identical to the old in-process answer so /admin/runtime and the
	// admin panel render unchanged.
	status() {
		return { enabled: this.enabled, ready: this.lastOk === true };
	}
}

module.exports = BridgeClient;
