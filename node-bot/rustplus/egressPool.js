// Which source IP a bot's Rust+ websocket leaves through.
//
// The game server accepts exactly 5 concurrent Rust+ sockets per SOURCE IP
// (measured 2026-07-29, see BotManager.getRuntimeStats) — so every extra
// egress IP is +5 bot slots per game server. Extra IPs arrive as SOCKS5
// proxies in EGRESS_PROXIES (comma-separated socks5:// URLs); the direct
// route (the host's own IP) is always endpoint 0. No proxies configured =
// direct-only = exactly the old behavior.
//
// Pure allocation logic, no sockets here: BotManager owns the pool and turns
// an endpoint into a SocksProxyAgent; RustPlusBot rides the result into the
// (patched) rustplus.js websocket constructor.

// "socks5://user:pass@1.2.3.4:1080" -> "1.2.3.4:1080" — the id is shown in
// /stats and logs, so credentials must never survive the parse.
function labelFor(url, index) {
	try {
		const u = new URL(url);
		return `${u.hostname}:${u.port || "1080"}`;
	} catch {
		return `proxy${index}`;
	}
}

// Env string -> endpoint list. Direct is always first, so with an empty/unset
// env the pool degenerates to a single endpoint and assignment is a no-op.
function parseEgressEndpoints(envStr) {
	const endpoints = [{ id: "direct", url: null }];
	for (const [i, raw] of String(envStr || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.entries()) {
		endpoints.push({ id: labelFor(raw, i + 1), url: raw });
	}
	return endpoints;
}

class EgressPool {
	constructor(endpoints, capacityPerEndpoint = 5) {
		this.endpoints = endpoints;
		this.capacity = capacityPerEndpoint;
		// botId -> { endpointIdx, serverKey }. In-memory on purpose: a process
		// restart re-allocates from a clean slate, which is also when the
		// endpoint list itself may have changed.
		this.assignments = new Map();
	}

	// Live per-endpoint load for one game server.
	countsFor(serverKey) {
		const counts = this.endpoints.map(() => 0);
		for (const a of this.assignments.values()) {
			if (a.serverKey === serverKey) counts[a.endpointIdx] += 1;
		}
		return counts;
	}

	// Sticky per bot: a reconnect must come back out of the SAME IP, or the
	// old socket's teardown racing the new dial would briefly hold a slot on
	// two IPs and the count model stops matching the game server's.
	assign(botId, serverKey) {
		const existing = this.assignments.get(botId);
		if (existing && existing.serverKey === serverKey) {
			return {
				endpoint: this.endpoints[existing.endpointIdx],
				overflow: false,
			};
		}
		// A bot whose server changed (credential rebuild) re-allocates fresh.
		this.assignments.delete(botId);
		const counts = this.countsFor(serverKey);
		// First endpoint with a free slot, in index order: direct fills first
		// and each proxy stays cold until every earlier IP is full, so an
		// unused proxy going down can never take bots with it.
		let best = counts.findIndex((c) => c < this.capacity);
		let overflow = false;
		if (best === -1) {
			// Over capacity on every endpoint: the next socket per IP will be
			// refused by the game server — allocate least-loaded anyway (the
			// caller warns) so the bot dials and the refusal is visible
			// instead of silent.
			best = 0;
			for (let i = 1; i < counts.length; i++) {
				if (counts[i] < counts[best]) best = i;
			}
			overflow = true;
		}
		this.assignments.set(botId, { endpointIdx: best, serverKey });
		return { endpoint: this.endpoints[best], overflow };
	}

	release(botId) {
		this.assignments.delete(botId);
	}

	// For /stats: endpoint list plus per-server distribution.
	snapshot() {
		const perServer = {};
		for (const a of this.assignments.values()) {
			const row = (perServer[a.serverKey] ??= this.endpoints.map(() => 0));
			row[a.endpointIdx] += 1;
		}
		return {
			endpoints: this.endpoints.map((e) => e.id),
			capacityPerEndpoint: this.capacity,
			perServer,
		};
	}
}

module.exports = { parseEgressEndpoints, EgressPool };
