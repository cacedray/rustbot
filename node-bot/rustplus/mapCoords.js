// Rust world-coordinate -> human position rendering, extracted verbatim from
// RustPlusBot (snapshot-tested in mapCoords.test.js). Rust grids are always
// 150x150 world units — that constant is load-bearing.

const CELL_SIZE = 150.0;

// In-map position -> grid ref like "G12". Column letters continue AA, AB, ...
// past Z (col > 25). Row 0 is the BOTTOM of the map (y up), grid numbers count
// down from the top.
function gridRef(x, y, mapSize) {
	let col = Math.floor(x / CELL_SIZE);
	let row = Math.floor(y / CELL_SIZE);

	let letter = "";
	if (col > 25) {
		letter += "A";
	}
	letter += String.fromCharCode(65 + (col % 26));

	let grds = Math.floor(mapSize / CELL_SIZE);
	return (letter += grds - 1 - row);
}

// Inverse of gridRef: a ref like "G12" -> the world-coord CENTER of that cell,
// or null when the ref doesn't name a cell on this map. Accepts exactly the
// lettering gridRef emits: A..Z, then AA..AZ (col 26..51) — a two-letter ref
// not starting with "A" can never come out of gridRef, so it's rejected.
function parseGridRef(ref, mapSize) {
	const m = /^([A-Za-z]{1,2})(\d{1,2})$/.exec(String(ref == null ? "" : ref).trim());
	const size = parseInt(mapSize);
	if (!m || !Number.isFinite(size) || size <= 0) return null;
	const letters = m[1].toUpperCase();
	let col;
	if (letters.length === 2) {
		if (letters[0] !== "A") return null;
		col = 26 + (letters.charCodeAt(1) - 65);
	} else {
		col = letters.charCodeAt(0) - 65;
	}
	const grds = Math.floor(size / CELL_SIZE);
	const row = grds - 1 - parseInt(m[2], 10);
	if (row < 0 || row >= grds) return null;
	const x = col * CELL_SIZE + CELL_SIZE / 2;
	const y = row * CELL_SIZE + CELL_SIZE / 2;
	if (x >= size) return null; // letter past the map's last column
	return { x, y };
}

// Rough position for markers outside the playable map (cargo on the ocean etc.).
function offMapPosition(x, y, mapSize) {
	let pos;

	if (y < mapSize * 0.2) {
		pos = "Bottom";
	} else if (y < mapSize * 0.8) {
		pos = "Middle";
	} else {
		pos = "Top";
	}

	if (x < mapSize * 0.2) {
		pos += " Left";
	} else if (x < mapSize * 0.8) {
		pos += " Middle";
	} else {
		pos += " Right";
	}

	return pos;
}

// Marker -> "G12" when inside the map, otherwise "Top Left" style.
function markerPosition(marker, mapSize) {
	const x = parseFloat(marker.x);
	const y = parseFloat(marker.y);
	const size = parseInt(mapSize);

	if (0 < y && y < size && 0 < x && x < size) {
		return gridRef(x, y, size);
	}
	return offMapPosition(x, y, size);
}

// True when the marker sits outside the playable square (the ocean margin) —
// the exact condition under which markerPosition falls back to "Top Left"
// style. Used to tell a heli flying off the edge (despawn) from a kill, and to
// spot ocean vending bursts (deep-sea event). Unknown coords/size -> false.
function isOffMap(marker, mapSize) {
	const x = parseFloat(marker && marker.x);
	const y = parseFloat(marker && marker.y);
	const size = parseInt(mapSize);
	if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(size)) {
		return false;
	}
	return !(0 < y && y < size && 0 < x && x < size);
}

module.exports = {
	gridRef,
	parseGridRef,
	offMapPosition,
	markerPosition,
	isOffMap,
	CELL_SIZE,
};
