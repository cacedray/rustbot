// Vending-order selection for !price / !find — extracted verbatim from
// RustPlusBot so the behavior players see is locked by tests; the bot keeps
// only the message formatting. Every lookup considers type-3 (vending) markers
// with sellOrders and in-stock orders only. Comparisons stay LOOSE (==) on
// purpose: item/currency ids arrive as numbers or strings depending on source.

// All in-stock {order, marker} pairs matching `match(order)`.
function inStockOrders(markers, match) {
	const hits = [];
	for (const marker of markers || []) {
		if (marker.type !== 3 || !marker.sellOrders) continue;
		for (const order of marker.sellOrders) {
			if (order.amountInStock > 0 && match(order)) {
				hits.push({ order, marker });
			}
		}
	}
	return hits;
}

// !price "<payment>" "<item>": cheapest first, capped at 4.
function specificOrders(markers, itemId, paymentId) {
	return inStockOrders(
		markers,
		(o) => o.itemId == itemId && o.currencyId == paymentId,
	)
		.sort((a, b) => a.order.costPerItem - b.order.costPerItem)
		.slice(0, 4);
}

// !price "<item>" (no payment): locations only, capped at 6. NOT sorted —
// preserves marker order, exactly like the original lookup did.
function direktOrders(markers, itemId) {
	return inStockOrders(markers, (o) => o.itemId == itemId).slice(0, 6);
}

// !find "<item>": cheapest first, one entry per distinct price+currency combo
// (so each line is a genuinely different buying option), capped at 5.
function findOptions(markers, itemId) {
	const orders = inStockOrders(markers, (o) => o.itemId == itemId).sort(
		(a, b) => a.order.costPerItem - b.order.costPerItem,
	);
	const seen = new Set();
	const picks = [];
	for (const hit of orders) {
		const key = hit.order.costPerItem + "|" + hit.order.currencyId;
		if (seen.has(key)) continue;
		seen.add(key);
		picks.push(hit);
		if (picks.length >= 5) break;
	}
	return picks;
}

module.exports = { inStockOrders, specificOrders, direktOrders, findOptions };
