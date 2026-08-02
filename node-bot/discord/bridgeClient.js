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

// "Is the Discord bot connected" is answered by polling the bridge's /healthz,
// which carries the gateway process's actual client.isReady(). It used to be
// inferred from the last send's outcome, which lied in both directions: a quiet
// stack sends nothing, so after a redeploy the answer stayed "down" forever and
// the health monitor alarmed on a working bot (13 hours on prod, 2026-08-01);
// and the bridge answers 202 before discord.js does anything, so a "successful"
// send never proved the session was alive either.
const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 5000;

class BridgeClient {
	constructor(baseUrl, controlKey) {
		this.baseUrl = (baseUrl || "").replace(/\/$/, "");
		this.controlKey = controlKey;
		// channelId -> tail of that channel's send chain
		this.chains = new Map();
		this.queued = new Map();
		// Last /healthz answer from the bridge, or null when it has not answered
		// one yet (boot, or bridge unreachable). `gateway` is whether that process
		// holds a token at all; `ready` is discord.js's isReady() over there.
		this.health = null;
		this.probeTimer = null;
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
			if (!res.ok) log.warn(`bridge ${path} answered HTTP ${res.status}`);
			return res.ok;
		} catch (err) {
			log.warn(`bridge ${path} failed: ${err && err.message}`);
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	// Ask the bridge how the Discord session is actually doing. /healthz sits
	// before the bridge's auth gate, so no control key is needed. Never rejects.
	async probe() {
		if (!this.enabled) return false;
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
		try {
			const res = await fetch(`${this.baseUrl}/healthz`, { signal: ctrl.signal });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = await res.json();
			const prev = this.health;
			this.health = { gateway: !!body.gateway, ready: !!body.ready };
			if (!prev || prev.ready !== this.health.ready) {
				log.info(
					`bridge gateway ${
						this.health.ready ? "ready" : this.health.gateway ? "not ready" : "disabled (no token)"
					}`,
				);
			}
			return true;
		} catch (err) {
			// One warning per outage: repeat failures land here with health already
			// cleared and stay quiet.
			if (this.health) log.warn(`bridge /healthz failed: ${err && err.message}`);
			this.health = null;
			return false;
		} finally {
			clearTimeout(timer);
		}
	}

	// One immediate probe plus a repeat every minute, unref'd so the timer never
	// holds the process open. Idempotent; a stack with no bridge URL never arms it.
	startProbing() {
		if (!this.enabled || this.probeTimer) return;
		this.probe();
		this.probeTimer = setInterval(() => this.probe(), PROBE_INTERVAL_MS);
		this.probeTimer.unref();
	}

	stopProbing() {
		if (this.probeTimer) clearInterval(this.probeTimer);
		this.probeTimer = null;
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
	// admin panel render unchanged. `enabled` folds in what the bridge knows: a
	// tokenless bridge (the dev stack) means Discord is not configured, which the
	// health monitor treats as fine rather than down. `ready` is the probed
	// session state — never inferred from send outcomes (see PROBE_INTERVAL_MS).
	status() {
		const h = this.health;
		return {
			enabled: this.enabled && (h ? h.gateway : true),
			ready: !!(h && h.gateway && h.ready),
		};
	}
}

module.exports = BridgeClient;
