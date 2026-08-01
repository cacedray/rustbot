// Minimal HTTP client for the bm-gateway (the stack's only BattleMetrics
// egress). Uniform result shape, never throws:
//   { ok, status, body }            HTTP answer (body = parsed JSON or null)
//   { netError: true, message }     gateway unreachable / timeout
// Injected into PlayerTracker so tests can swap in a fake.

const TIMEOUT_MS = 10000;

// `callerId` identifies this bot to the gateway (x-caller-id). The gateway's
// budget is one bucket for the whole stack, so without it one bot spending
// interactive lookups starves every other bot's roster poll and there is no way
// to tell whose traffic it was.
function createGatewayClient(baseUrl, fetchImpl = fetch, callerId = "") {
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
			const headers = {};
			if (body) headers["Content-Type"] = "application/json";
			if (callerId) headers["x-caller-id"] = String(callerId);
			// The gateway refuses anything but /health without this.
			if (process.env.BM_GATEWAY_KEY) {
				headers["x-gateway-key"] = process.env.BM_GATEWAY_KEY;
			}
			const res = await fetchImpl(url, {
				method,
				headers: Object.keys(headers).length ? headers : undefined,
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
