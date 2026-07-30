const { test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeTargetLang, isAsciiSafeLang } = require("./translateLangs.js");

test("normalizeTargetLang uppercases plain codes", () => {
	assert.equal(normalizeTargetLang("es"), "ES");
	assert.equal(normalizeTargetLang("De"), "DE");
	assert.equal(normalizeTargetLang("RU"), "RU");
});

test("normalizeTargetLang defaults the region-ambiguous codes", () => {
	assert.equal(normalizeTargetLang("en"), "EN-US");
	assert.equal(normalizeTargetLang("pt"), "PT-BR");
});

test("normalizeTargetLang passes an explicit region through untouched", () => {
	assert.equal(normalizeTargetLang("en-gb"), "EN-GB");
	assert.equal(normalizeTargetLang("pt-pt"), "PT-PT");
});

test("normalizeTargetLang rejects empty input", () => {
	assert.equal(normalizeTargetLang(""), null);
	assert.equal(normalizeTargetLang("   "), null);
	assert.equal(normalizeTargetLang(undefined), null);
});

test("isAsciiSafeLang: Latin-script targets are safe", () => {
	for (const lang of ["ES", "DE", "FR", "EN-US", "PT-BR", "NL", "PL", "TR"]) {
		assert.ok(isAsciiSafeLang(lang), lang);
	}
});

test("isAsciiSafeLang: non-Latin scripts are not safe", () => {
	for (const lang of ["RU", "UK", "JA", "KO", "ZH", "AR", "EL", "HE"]) {
		assert.ok(!isAsciiSafeLang(lang), lang);
	}
});
