// Pure diff for the !watch command. Given the current vending markers (type 3),
// the set of watched item ids, and the set of listing keys we've already announced,
// return the newly-appeared in-stock listings and the refreshed seen-set.
//
// A listing is keyed by `${markerId}|${itemId}` so a restock after a sellout
// re-announces: when stock hits 0 the key leaves nextSeen, and when it returns the
// key is absent from `seen` again → counted as new. Pure + dependency-free so it's
// unit-testable (see vendingWatch.test.js).
function diffWatchedListings(markers, watchedItemIds, seen) {
	const nextSeen = new Set();
	const newListings = [];
	for (const marker of markers || []) {
		if (marker.type !== 3 || !marker.sellOrders) continue;
		for (const order of marker.sellOrders) {
			if (!watchedItemIds.has(order.itemId)) continue;
			if (!(order.amountInStock > 0)) continue;
			const key = marker.id + "|" + order.itemId;
			nextSeen.add(key);
			if (!seen.has(key)) newListings.push({ markerId: marker.id, order, marker });
		}
	}
	return { newListings, nextSeen };
}

module.exports = { diffWatchedListings };
