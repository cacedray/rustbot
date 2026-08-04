const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildStatusEmbed, formatRustTime, FOOTER_TAG } = require("./statusPanel.js");

const NOW = 1_000_000_000_000;
const field = (embed, name) => embed.fields.find((f) => f.name.startsWith(name));

test("formatRustTime renders HH:MM and handles edges", () => {
	assert.equal(formatRustTime(14.5), "14:30");
	assert.equal(formatRustTime(0), "00:00");
	assert.equal(formatRustTime(9.999), "10:00"); // rounds up cleanly, no 09:60
	assert.equal(formatRustTime(undefined), "unknown");
	assert.equal(formatRustTime("nope"), "unknown");
});

test("buildStatusEmbed renders population, time and teammates", () => {
	const embed = buildStatusEmbed(
		{
			serverName: "Rusticated",
			players: 120,
			maxPlayers: 200,
			queued: 4,
			timeText: "14:30",
			onlineNames: ["Alice", "Bob"],
		},
		NOW,
	);
	assert.match(embed.title, /Rusticated/);
	assert.equal(field(embed, "Population").value, "120 / 200 (+4 queued)");
	assert.equal(field(embed, "Time").value, "14:30");
	assert.equal(field(embed, "Teammates online").name, "Teammates online (2)");
	assert.equal(field(embed, "Teammates online").value, "Alice, Bob");
	// There is no event field. Rust+ stopped sending heli/cargo/oil markers, so
	// every line in it read "not seen" forever in a message that re-edits itself
	// every 60s.
	assert.equal(field(embed, "Recent events"), undefined);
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
