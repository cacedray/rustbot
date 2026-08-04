const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	buildStatusEmbed,
	formatRustTime,
	eventLine,
	FOOTER_TAG,
} = require("./statusPanel.js");
const { MARKERS_SHELVED } = require("./shelvedCommands.js");

const NOW = 1_000_000_000_000;
const minsAgoTs = (m) => NOW - m * 60000;
const field = (embed, name) => embed.fields.find((f) => f.name.startsWith(name));

test("formatRustTime renders HH:MM and handles edges", () => {
	assert.equal(formatRustTime(14.5), "14:30");
	assert.equal(formatRustTime(0), "00:00");
	assert.equal(formatRustTime(9.999), "10:00"); // rounds up cleanly, no 09:60
	assert.equal(formatRustTime(undefined), "unknown");
	assert.equal(formatRustTime("nope"), "unknown");
});

test("eventLine covers active / left / spawned / called / never", () => {
	assert.equal(eventLine("Heli", { activeGrid: "G12" }, NOW), "Heli: in G12");
	assert.equal(eventLine("Heli", { leftAt: minsAgoTs(5) }, NOW), "Heli: left 5m ago");
	assert.equal(eventLine("Heli", { spawnedAt: minsAgoTs(12) }, NOW), "Heli: 12m ago");
	assert.equal(eventLine("Large Oil", { calledAt: minsAgoTs(3) }, NOW), "Large Oil: 3m ago");
	assert.equal(eventLine("Cargo", null, NOW), "Cargo: not seen");
	assert.equal(eventLine("Cargo", { spawnedAt: 0 }, NOW), "Cargo: not seen");
});

test("buildStatusEmbed renders population, time, teammates and the event field", () => {
	const embed = buildStatusEmbed(
		{
			serverName: "Rusticated",
			players: 120,
			maxPlayers: 200,
			queued: 4,
			timeText: "14:30",
			onlineNames: ["Alice", "Bob"],
			events: {
				heli: { activeGrid: "G12" },
				cargo: { leftAt: minsAgoTs(8) },
				large: { calledAt: minsAgoTs(2) },
				small: null,
			},
		},
		NOW,
	);
	assert.match(embed.title, /Rusticated/);
	assert.equal(field(embed, "Population").value, "120 / 200 (+4 queued)");
	assert.equal(field(embed, "Time").value, "14:30");
	assert.equal(field(embed, "Teammates online").name, "Teammates online (2)");
	assert.equal(field(embed, "Teammates online").value, "Alice, Bob");
	// The event field is shelved while Rust+ sends no event markers: every line
	// would read "not seen" forever in a message that re-edits itself every 60s.
	// The line renderer itself is still covered by the eventLine test above.
	if (MARKERS_SHELVED) {
		assert.equal(field(embed, "Recent events"), undefined);
	} else {
		assert.equal(
			field(embed, "Recent events").value,
			"Heli: in G12\nCargo: left 8m ago\nLarge Oil: 2m ago\nSmall Oil: not seen",
		);
	}
	assert.equal(embed.footer.text, FOOTER_TAG);
});

test("buildStatusEmbed degrades gracefully with missing data", () => {
	const embed = buildStatusEmbed({}, NOW);
	assert.equal(field(embed, "Population").value, "unknown");
	assert.equal(field(embed, "Time").value, "unknown");
	assert.equal(field(embed, "Teammates online").name, "Teammates online (0)");
	assert.equal(field(embed, "Teammates online").value, "nobody online");
	assert.equal(embed.footer.text, FOOTER_TAG);
});

test("population omits the queue note when none queued", () => {
	const embed = buildStatusEmbed(
		{ players: 50, maxPlayers: 100, queued: 0 },
		NOW,
	);
	assert.equal(field(embed, "Population").value, "50 / 100");
});
