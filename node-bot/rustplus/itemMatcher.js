// Fuzzy item-name matcher for !price / !find / !watch.
//
// Pure logic, no I/O: given the item table (array of { itemName, itemId, ... } from
// rustItems.json) and a user query, return the best-matching item or null. The old
// behavior was exact (case-insensitive) only, so `sulf` or a typo returned nothing.
//
// Strategy — first hit wins, most-confident first:
//   1. exact   — normalized name equals the query  (so a full name always wins)
//   2. alias   — curated in-game shorthand (`ak`, `rifle`) that isn't a substring
//   3. prefix  — name starts with the query        (`sulf` -> Sulfur)
//   4. substr  — name contains the query           (`headdress` -> Wolf Headdress)
//   5. fuzzy   — closest by edit distance, tightly bounded (`sulfer` -> Sulfur)
// Ties prefer the shortest name (then alphabetical) so the plain item beats variants
// (`sulf` -> "Sulfur", not "Sulfur Ore" / "Sulfur Component Box"). Gibberish -> null.

// Compact key: lowercase, keep only [a-z0-9]. Folds away case, spaces and punctuation,
// so "5.56 Rifle Ammo", "5.56 rifle ammo" and "556 rifle ammo" all collide.
function normalize(s) {
	return String(s == null ? "" : s)
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "");
}

// Common Rust shorthands that are NOT substrings of the real item name. Each value must
// be an exact itemName present in the table (unknown targets are ignored). Keyed by the
// normalized query.
const ALIASES = {
	ak: "Assault Rifle",
	rifle: "Assault Rifle",
	ar: "Assault Rifle",
	bolty: "Bolt Action Rifle",
	semi: "Semi-Automatic Rifle",
	c4: "Timed Explosive Charge",
	boom: "Timed Explosive Charge",
	hqm: "High Quality Metal",
	gp: "Gun Powder",
	lgf: "Low Grade Fuel",
	frags: "Metal Fragments",
	frag: "Metal Fragments",
	rockets: "Rocket",
};

// Levenshtein edit distance (small strings; iterative two-row DP).
function editDistance(a, b) {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	let cur = new Array(b.length + 1);
	for (let i = 1; i <= a.length; i++) {
		cur[0] = i;
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
		}
		[prev, cur] = [cur, prev];
	}
	return prev[b.length];
}

// Pick the entry with the shortest normalized key; tie-break alphabetically by key so the
// result is deterministic. `entries` is [{ item, key }].
function pickShortest(entries) {
	let best = null;
	for (const e of entries) {
		if (
			!best ||
			e.key.length < best.key.length ||
			(e.key.length === best.key.length && e.key < best.key)
		) {
			best = e;
		}
	}
	return best ? best.item : null;
}

// Bound for the fuzzy step: tight for short queries so 2-char inputs can't slop onto
// random items, looser for longer ones.
function fuzzyBudget(len) {
	if (len <= 3) return 0;
	if (len <= 6) return 1;
	return 2;
}

// Return the best-matching item object, or null. `items` is the rustItems.json array.
function matchItem(items, query) {
	if (!Array.isArray(items) || !items.length) return null;
	const q = normalize(query);
	if (!q) return null;

	// Precompute normalized keys once.
	const entries = items
		.filter((it) => it && it.itemName != null)
		.map((it) => ({ item: it, key: normalize(it.itemName) }));

	// 1. exact
	const exact = entries.filter((e) => e.key === q);
	if (exact.length) return pickShortest(exact);

	// 2. alias -> exact name in the table
	const aliasTarget = ALIASES[q];
	if (aliasTarget) {
		const aliasKey = normalize(aliasTarget);
		const hit = entries.filter((e) => e.key === aliasKey);
		if (hit.length) return pickShortest(hit);
	}

	// 3. prefix
	const prefix = entries.filter((e) => e.key.startsWith(q));
	if (prefix.length) return pickShortest(prefix);

	// 4. substring
	const substr = entries.filter((e) => e.key.includes(q));
	if (substr.length) return pickShortest(substr);

	// 5. fuzzy (closest within budget)
	const budget = fuzzyBudget(q.length);
	if (budget > 0) {
		let best = null;
		for (const e of entries) {
			// Skip wildly different lengths — can't be within budget anyway.
			if (Math.abs(e.key.length - q.length) > budget) continue;
			const d = editDistance(q, e.key);
			if (d > budget) continue;
			if (
				!best ||
				d < best.d ||
				(d === best.d && e.key.length < best.key.length) ||
				(d === best.d && e.key.length === best.key.length && e.key < best.key)
			) {
				best = { item: e.item, key: e.key, d };
			}
		}
		if (best) return best.item;
	}

	return null;
}

// Convenience: best-match itemId or null (drop-in for the old getItemIdbyName).
function matchItemId(items, query) {
	const it = matchItem(items, query);
	return it ? it.itemId : null;
}

module.exports = { matchItem, matchItemId, normalize, editDistance };
