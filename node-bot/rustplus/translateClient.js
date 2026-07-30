// Minimal DeepL client for !translate. Free/Developer-plan keys are suffixed
// ":fx" and must hit api-free.deepl.com; paid-plan keys hit api.deepl.com — see
// https://developers.deepl.com/docs/getting-started/auth. Never throws: callers
// get a discriminated result, same contract as tracking/gatewayClient.js.

const TIMEOUT_MS = 10000;

function createTranslateClient(apiKey, fetchImpl = fetch) {
	const host = apiKey.endsWith(":fx") ? "api-free.deepl.com" : "api.deepl.com";
	const url = `https://${host}/v2/translate`;

	async function translate(text, targetLang) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
		try {
			const res = await fetchImpl(url, {
				method: "POST",
				headers: {
					Authorization: `DeepL-Auth-Key ${apiKey}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ text: [text], target_lang: targetLang }),
				signal: controller.signal,
			});
			if (!res.ok) {
				// 456 = quota exceeded (the free plan's 1M-characters-total cap);
				// 400 usually means an unrecognized target_lang.
				return {
					ok: false,
					status: res.status,
					quotaExceeded: res.status === 456,
					message: `deepl responded ${res.status}`,
				};
			}
			const body = await res.json().catch(() => null);
			const first = body?.translations?.[0];
			if (!first) {
				return { ok: false, status: res.status, message: "empty deepl response" };
			}
			return {
				ok: true,
				text: first.text,
				detectedSourceLang: first.detected_source_language,
			};
		} catch (err) {
			return { ok: false, netError: true, message: (err && err.message) || "fetch failed" };
		} finally {
			clearTimeout(timer);
		}
	}

	return { translate };
}

module.exports = { createTranslateClient };
