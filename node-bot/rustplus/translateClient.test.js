const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createTranslateClient } = require("./translateClient.js");

function fakeFetch(handler) {
	return async (url, opts) => handler(String(url), opts);
}

test("translate: posts to the free host for a :fx key and returns the translation", async () => {
	let seenUrl, seenOpts;
	const client = createTranslateClient(
		"abc123:fx",
		fakeFetch((url, opts) => {
			seenUrl = url;
			seenOpts = opts;
			return {
				ok: true,
				status: 200,
				json: async () => ({
					translations: [{ text: "hola", detected_source_language: "EN" }],
				}),
			};
		}),
	);

	const result = await client.translate("hi", "ES");
	assert.equal(seenUrl, "https://api-free.deepl.com/v2/translate");
	assert.equal(seenOpts.headers.Authorization, "DeepL-Auth-Key abc123:fx");
	assert.deepEqual(JSON.parse(seenOpts.body), { text: ["hi"], target_lang: "ES" });
	assert.deepEqual(result, { ok: true, text: "hola", detectedSourceLang: "EN" });
});

test("translate: uses the paid host for a non-:fx key", async () => {
	let seenUrl;
	const client = createTranslateClient(
		"paidkey123",
		fakeFetch((url) => {
			seenUrl = url;
			return { ok: true, status: 200, json: async () => ({ translations: [{ text: "x" }] }) };
		}),
	);
	await client.translate("hi", "DE");
	assert.equal(seenUrl, "https://api.deepl.com/v2/translate");
});

test("translate: flags quota-exceeded (456) distinctly from other errors", async () => {
	const client = createTranslateClient(
		"key:fx",
		fakeFetch(() => ({ ok: false, status: 456 })),
	);
	const result = await client.translate("hi", "ES");
	assert.equal(result.ok, false);
	assert.equal(result.quotaExceeded, true);
});

test("translate: a bad target_lang (400) is not treated as quota exhaustion", async () => {
	const client = createTranslateClient(
		"key:fx",
		fakeFetch(() => ({ ok: false, status: 400 })),
	);
	const result = await client.translate("hi", "XX");
	assert.equal(result.ok, false);
	assert.equal(result.quotaExceeded, false);
});

test("translate: network failure never throws", async () => {
	const client = createTranslateClient(
		"key:fx",
		async () => {
			throw new Error("boom");
		},
	);
	const result = await client.translate("hi", "ES");
	assert.deepEqual(result, { ok: false, netError: true, message: "boom" });
});
