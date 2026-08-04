// Commands that Rust+ no longer has the data to answer.
//
// Facepunch stopped sending vending-machine and event map markers over Rust+:
// rust_reboot/main #159958, "Stop sending vending machine and event map markers
// (cargo, heli, travelling vendor) to Rust+". A second commit, #160075, stopped
// sending the map seed.
//
// Verified live 2026-08-04 against `ccdray staging test` on changeset 160126
// (steam buildid 24546704, protocol 2632.287.1), freshly wiped:
//   * getMapMarkers returned an EMPTY marker list on three consecutive polls,
//     while RCON `entity.find_entity vendingmachine` listed fourteen NPC vending
//     machines at Outpost/Bandit Camp/water wells, each with its own live
//     `vending_mapmarker` entity. The entities exist; Rust+ is not told.
//   * getInfo carries neither field 10 (seed) nor field 11 (salt) on the wire.
//   * getMap is UNAFFECTED: a 931 KB JPEG, 68 monuments and the background
//     colour still arrive. The map itself is not shelved.
//
// The implementations behind these commands are deliberately LEFT IN PLACE and
// untouched. This set is the only thing standing between them and the user, so
// if Facepunch reverts, emptying it brings every command back exactly as it was.

const SHELVED_COMMANDS = new Set([
	// Event markers: type 4 = CH47 / oil-rig call, 5 = cargo ship, 8 = heli.
	"!heli",
	"!cargo",
	"!small",
	"!large",
	// Vending markers (type 3) and the sellOrders that ride on them.
	"!price",
	"!find",
	"!compete",
	"!watch",
	"!unwatch",
	"!watchlist",
]);

// In-game chat is ASCII only and truncates at 128 characters, so the whole
// explanation has to fit one line. Answering at all is the point: a shelved
// command that silently does nothing reads as "the bot is broken", and the
// cause is a Rust update rather than anything the team can fix.
const SHELVED_NOTICE =
	"Rust+ no longer sends shop or event map markers after a Rust update, so that command is off for now.";

// The same fact, for the surfaces that are not commands: the Discord live-status
// panel's event field, and anything else that would render a permanently empty
// row. Flip this and the set above together.
const MARKERS_SHELVED = true;

const isShelved = (command) =>
	SHELVED_COMMANDS.has(String(command || "").toLowerCase());

module.exports = { SHELVED_COMMANDS, SHELVED_NOTICE, MARKERS_SHELVED, isShelved };
