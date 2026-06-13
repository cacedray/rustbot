// Name-matching for !track (pure, unit-tested).
//
// Why this exists: BattleMetrics' player search (filter[search]) does token-OR matching
// across a player's whole *alias history*, so "[IDF] perc" returns everyone who was ever
// "perc" OR ever "[IDF] …" — clan tags are volatile and dilute the result. We instead
// search BM with the most distinctive *core* token (clan tags stripped), then rank the
// candidates here against the full query so the player whose current name matches ALL the
// typed tokens (e.g. "[IDF] perc") floats to the top, and only auto-pick a clear winner.

// Lowercased letter/number tokens, Unicode-aware so non-Latin names (Cyrillic, CJK, …)
// tokenize too — e.g. "Тазалаг" -> ["тазалаг"]. A plain [a-z0-9] split would drop every
// non-Latin character, leaving an empty token list so the name could never be matched.
// "[IDF] perc" -> ["idf","perc"]; "5.56" -> ["5","56"].
function tokens(s) {
	return String(s == null ? "" : s)
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

// The single most distinctive token to seed the BM search with: drop bracketed clan tags
// ([], (), {}) first (volatile/noisy), then take the longest remaining token. Falls back
// to the longest token of the whole query if nothing remains.
function searchTerm(query) {
	const core = String(query == null ? "" : query).replace(
		/[[({][^\])}]*[\])}]/g,
		" ",
	);
	let toks = tokens(core);
	if (!toks.length) toks = tokens(query);
	toks.sort((a, b) => b.length - a.length);
	return toks[0] || "";
}

// Score a candidate name against the query's tokens.
function score(name, qTokens) {
	const cset = new Set(tokens(name));
	let matched = 0;
	for (const t of qTokens) if (cset.has(t)) matched++;
	return {
		matched,
		allMatched: qTokens.length > 0 && matched === qTokens.length,
		extra: Math.max(0, cset.size - matched), // extra tokens in the name = looser fit
	};
}

// Rank candidates ([{id,name,online?}]) best-first against the query.
function rankCandidates(candidates, query) {
	const qTokens = tokens(query);
	return (candidates || [])
		.map((c) => ({ ...c, score: score(c.name, qTokens) }))
		.sort((a, b) => {
			if (a.score.allMatched !== b.score.allMatched)
				return a.score.allMatched ? -1 : 1;
			if (a.score.matched !== b.score.matched) return b.score.matched - a.score.matched;
			if (a.score.extra !== b.score.extra) return a.score.extra - b.score.extra;
			if (!!a.online !== !!b.online) return a.online ? -1 : 1; // prefer online on ties
			return 0;
		});
}

// Decide from the ranked candidates:
//   { type:"none" }                              nothing matched a token
//   { type:"one", player:{id,name} }             a clear single winner -> auto-track
//   { type:"many", candidates:[…], strong:[…] }  ambiguous; strong = all-token matches
// "Clear winner" = top matched all query tokens AND strictly beats #2 (more tokens, or a
// tighter fit). A bare common name like "perc" stays ambiguous (many equal matches).
function pickMatch(candidates, query) {
	const ranked = rankCandidates(candidates, query);
	const viable = ranked.filter((c) => c.score.matched > 0);
	if (viable.length === 0) return { type: "none" };

	const [top, second] = viable;
	const clear =
		top.score.allMatched &&
		(!second ||
			!second.score.allMatched ||
			top.score.matched > second.score.matched ||
			top.score.extra < second.score.extra);

	const plain = (c) => ({ id: c.id, name: c.name, online: c.online });
	if (clear) return { type: "one", player: { id: top.id, name: top.name } };

	return {
		type: "many",
		candidates: viable.slice(0, 15).map(plain),
		strong: viable.filter((c) => c.score.allMatched).map(plain),
	};
}

module.exports = { tokens, searchTerm, rankCandidates, pickMatch };
