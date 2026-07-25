// Market read for !compete: what an item ALREADY sells for in the main shop
// currencies, and what to price it at to undercut. Pure — RustPlusBot only
// hands in the markers and a grid formatter (same split as shopLookup.js).
//
// Two things this does that !price / !find deliberately don't:
//  - PER-UNIT prices. A sell order lists `quantity` items for `costPerItem`, so
//    a "2 for 300" shop competes at 150 each. Undercutting the printed 300
//    would price you 2x ABOVE the shop you meant to beat.
//  - Blueprints excluded. A BP of an item is a different good; its price says
//    nothing about what the item itself goes for.
//
// Currencies are limited to the main ones because those are what a player can
// actually restock a machine with — an item priced in, say, Tuna Cans is not a
// market you compete in.

// In "which currency does this market actually run on" order: scrap is the
// default Rust shop currency, the rest are the raid/fuel materials people
// trade in bulk. Names must match paymentIds.json (that file owns the ids).
const MAIN_CURRENCY_NAMES = ["scrap", "sulfur", "hqm", "crude", "diesel"];

// How far under the cheapest listing to suggest. 5% is enough to win the sort
// in-game without giving the item away.
const UNDERCUT_PCT = 0.05;

// Resolve the main currency names against the bot's payment table, keeping the
// order above. Silently skips any name the table doesn't carry.
function mainCurrencies(paymentItems) {
	const out = [];
	for (const name of MAIN_CURRENCY_NAMES) {
		const hit = (paymentItems || []).find(
			(p) => p && String(p.name).toLowerCase() === name,
		);
		if (hit) out.push({ name, itemId: hit.itemId });
	}
	return out;
}

// costPerItem is the price of the whole `quantity` stack — normalize so bulk
// and single listings are comparable. Missing/0 quantity reads as 1.
function unitPrice(order) {
	const qty = Number(order.quantity) > 0 ? Number(order.quantity) : 1;
	return Number(order.costPerItem) / qty;
}

// UNDERCUT_PCT under the cheapest, in whole units, and never rounded back up to
// (or past) the price it's meant to beat. null = the market is already at 1 and
// there's nothing left to undercut.
function undercutPrice(unit) {
	if (!(unit > 0)) return null;
	const strictlyCheaper = Math.ceil(unit) - 1;
	const cut = Math.min(Math.floor(unit * (1 - UNDERCUT_PCT)), strictlyCheaper);
	return cut >= 1 ? cut : null;
}

// Whole prices stay whole; a bulk listing that divides out fractional keeps one
// decimal, so "2 for 67" reads as 33.5 each instead of a rounded-off 34.
function fmtPrice(n) {
	return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// The market for one item:
//   shops        distinct vendys with it in stock (ANY currency)
//   rows         one per main currency that has it: cheapest unit price, where,
//                how many listings, and the undercut suggestion
//   otherOnly    listings priced in something outside the main set
// Rows are ordered by how busy that currency's market is (most listings first),
// ties broken by the canonical currency order.
function competeMarket(markers, itemId, currencies) {
	const byCurrency = new Map();
	const shops = new Set();
	let otherOnly = 0;
	for (const marker of markers || []) {
		if (marker.type !== 3 || !marker.sellOrders) continue;
		for (const order of marker.sellOrders) {
			if (!(order.amountInStock > 0)) continue;
			if (order.itemId != itemId) continue;
			if (order.itemIsBlueprint) continue;
			shops.add(marker.id);
			const cur = order.currencyIsBlueprint
				? null
				: (currencies || []).find((c) => c.itemId == order.currencyId);
			if (!cur) {
				otherOnly++;
				continue;
			}
			const unit = unitPrice(order);
			const prev = byCurrency.get(cur.name);
			if (!prev) {
				byCurrency.set(cur.name, { name: cur.name, unit, listings: 1, marker });
			} else {
				prev.listings++;
				if (unit < prev.unit) {
					prev.unit = unit;
					prev.marker = marker;
				}
			}
		}
	}
	const rank = new Map((currencies || []).map((c, i) => [c.name, i]));
	const rows = [...byCurrency.values()]
		.map((r) => ({ ...r, undercut: undercutPrice(r.unit) }))
		.sort((a, b) => b.listings - a.listings || rank.get(a.name) - rank.get(b.name));
	return { shops: shops.size, rows, otherOnly };
}

// Rust chat truncates around 128 chars, so a long currency list goes out as
// several messages instead of one silently cut one (same rule as !upkeep).
function capLines(prefix, segments, maxLen = 120) {
	const lines = [];
	let line = prefix;
	for (const seg of segments) {
		const glue = line === prefix ? "" : ",";
		if (line.length + glue.length + 1 + seg.length <= maxLen) {
			line += glue + " " + seg;
		} else {
			lines.push(line);
			line = prefix + " " + seg;
		}
	}
	if (line !== prefix) lines.push(line);
	return lines;
}

// The player-facing answer. `gridOf(marker)` renders a marker as a grid ref.
function competeLines(label, market, gridOf) {
	if (market.rows.length === 0) {
		if (market.shops === 0) {
			return ["Nobody is selling " + label + " right now - you set the price."];
		}
		return [
			label +
				" - " +
				market.shops +
				(market.shops === 1 ? " shop has" : " shops have") +
				" it, none priced in " +
				MAIN_CURRENCY_NAMES.join("/") +
				". Name your price.",
		];
	}
	const priced = market.rows.map(
		(r) => fmtPrice(r.unit) + " " + r.name + " (" + gridOf(r.marker) + ")",
	);
	const lines = capLines(
		label +
			" - " +
			market.shops +
			(market.shops === 1 ? " shop selling. Cheapest each:" : " shops selling. Cheapest each:"),
		priced,
	);
	const cuts = market.rows.filter((r) => r.undercut !== null);
	if (cuts.length === 0) {
		lines.push("Already at rock bottom - can't undercut " + label + ".");
		return lines;
	}
	// The note rides the first undercut line, so its length comes out of that
	// line's budget rather than pushing it past the truncation point.
	const note = " (" + Math.round(UNDERCUT_PCT * 100) + "% under, per item)";
	const cutLines = capLines(
		"Undercut at:",
		cuts.map((r) => r.undercut + " " + r.name),
		120 - note.length,
	);
	cutLines[0] += note;
	return lines.concat(cutLines);
}

module.exports = {
	MAIN_CURRENCY_NAMES,
	UNDERCUT_PCT,
	mainCurrencies,
	unitPrice,
	undercutPrice,
	competeMarket,
	competeLines,
};
