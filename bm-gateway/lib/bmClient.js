// Thin fetch wrapper for api.battlemetrics.com: auth header, identifying
// User-Agent (BM asks integrations to be identifiable — also appeal evidence),
// timeout, and a uniform result shape. Never throws on HTTP status — only on
// network/timeout trouble ({ netError: true }).

const DEFAULT_BASE = "https://api.battlemetrics.com";

function createBmClient({
	token,
	contact,
	baseUrl = DEFAULT_BASE,
	relayKey,
	timeoutMs = 15000,
	fetchImpl = fetch,
	version = "1.0.0",
} = {}) {
	const headers = {
		"User-Agent": `rustplus-mono-bm-gateway/${version}${contact ? ` (${contact})` : ""}`,
		Accept: "application/json",
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	// The relay key is a secret shared with OUR relay and means nothing to
	// BattleMetrics. Sending it whenever it happens to be set meant a .env that
	// switched to direct egress but forgot to clear the key handed the relay's
	// shared secret to api.battlemetrics.com (and Cloudflare) on every call.
	if (relayKey && baseUrl !== DEFAULT_BASE) headers["x-relay-key"] = relayKey;

	async function request(method, path, { params, body } = {}) {
		const url = new URL(path, baseUrl);
		if (params) {
			for (const [k, v] of Object.entries(params)) {
				if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
			}
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const started = Date.now();
		let res;
		try {
			res = await fetchImpl(url, {
				method,
				headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
				body: body ? JSON.stringify(body) : undefined,
				signal: controller.signal,
			});
		} catch (err) {
			throw { netError: true, message: err && err.message ? err.message : "fetch failed" };
		} finally {
			clearTimeout(timer);
		}

		const ms = Date.now() - started;
		const bodyText = await res.text().catch(() => "");
		let bodyJson = null;
		try {
			bodyJson = bodyText ? JSON.parse(bodyText) : null;
		} catch {
			bodyJson = null; // e.g. a Cloudflare HTML ban page
		}
		return {
			ok: res.ok,
			status: res.status,
			ms,
			path: url.pathname + url.search,
			bodyJson,
			bodyText,
			retryAfter: res.headers.get("retry-after"),
		};
	}

	return {
		get: (path, params) => request("GET", path, { params }),
		post: (path, body) => request("POST", path, { body }),
	};
}

module.exports = { createBmClient, DEFAULT_BASE };
