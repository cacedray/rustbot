// DeepL requires region-qualified target codes for a couple of languages — a bare
// "EN" or "PT" is rejected as a *target* (fine as a detected source). Default them
// to the most common variant; everything else is just uppercased and passed
// through, so an unknown/typo'd code surfaces as DeepL's own error instead of
// being silently swallowed here.
const TARGET_ALIASES = {
	EN: "EN-US",
	PT: "PT-BR",
};

function normalizeTargetLang(input) {
	const code = String(input || "").trim().toUpperCase();
	if (!code) return null;
	return TARGET_ALIASES[code] || code;
}

// Rust chat is ASCII-only (chatSanitizer.js) — a translation into one of these
// scripts folds to a wall of "?" in-game, so those replies go to Discord only.
const NON_ASCII_SCRIPT_PREFIXES = new Set([
	"RU", "UK", "BG", "SR", "EL", "JA", "KO", "ZH", "AR", "HE", "TH", "HI", "KA", "HY",
]);

function isAsciiSafeLang(targetLang) {
	const prefix = String(targetLang || "").split("-")[0].toUpperCase();
	return !NON_ASCII_SCRIPT_PREFIXES.has(prefix);
}

module.exports = { normalizeTargetLang, isAsciiSafeLang };
