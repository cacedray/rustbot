// Minimal HTTP client for the bm-gateway (the stack's only BattleMetrics
// egress). Uniform result shape, never throws:
//   { ok, status, body }            HTTP answer (body = parsed JSON or null)
//   { netError: true, message }     gateway unreachable / timeout
// Injected into PlayerTracker so tests can swap in a fake.

const TIMEOUT_MS = 10000;

function createGatewayClient(baseUrl, fetchImpl = fetch) {
	async function request(method, path, { params, body } = {}) {
		let url;
		try {
			url = new URL(path, baseUrl);
		} catch {
			return { netError: true, message: `bad gateway url: ${baseUrl}` };
		}
		if (params) {
			for (const [k, v] of Object.entries(params)) {
				if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
			}
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
		try {
			const res = await fetchImpl(url, {
				method,
				headers: body ? { "Content-Type": "application/json" } : undefined,
				body: body ? JSON.stringify(body) : undefined,
				signal: controller.signal,
			});
			const text = await res.text().catch(() => "");
			let json = null;
			try {
				json = text ? JSON.parse(text) : null;
			} catch {
				json = null;
			}
			return { ok: res.ok, status: res.status, body: json };
		} catch (err) {
			return { netError: true, message: (err && err.message) || "fetch failed" };
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		get: (path, params) => request("GET", path, { params }),
		post: (path, body) => request("POST", path, { body }),
	};
}

module.exports = { createGatewayClient };
