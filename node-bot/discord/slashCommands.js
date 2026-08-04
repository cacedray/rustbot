// Slash-command registry for Discord.
//
// Single source of truth for the application (slash) commands that mirror the in-game
// `!` commands. Each entry maps 1:1 to a RustCommandHandler command; an optional `arg`
// becomes one Discord STRING option that is forwarded verbatim as the `!` command's
// argument. Keeping the list here (pure data) lets us build both the Discord
// registration payload and the in-game command string from one place — and unit-test it
// without a live Discord connection.
//
// `shelved: true` marks an entry whose in-game command no longer has data behind it
// (rustplus/shelvedCommands.js has the measurement). Shelved entries stay in this list
// on purpose — they are the record of what the registry looked like and what to put
// back — but toApplicationCommands() drops them, so Discord never offers a slash
// command that would answer with the "that command is off" notice.

const STRING_OPTION = 3; // Discord ApplicationCommandOptionType.String

const SLASH_COMMANDS = [
	{ name: "pop", description: "Show current / max players" },
	{ name: "time", description: "Show the in-game time" },
	{ name: "wipe", description: "Time since / until the last wipe" },
	{ name: "heli", description: "Patrol helicopter status", shelved: true },
	{ name: "cargo", description: "Cargo ship status", shelved: true },
	{ name: "small", description: "Small oil rig status", shelved: true },
	{ name: "large", description: "Large oil rig status", shelved: true },
	{
		name: "upkeep",
		description: "TC upkeep overview, or one TC in detail",
		arg: { name: "tc", description: "TC name for exact time + stock", required: false },
	},
	{ name: "tracklist", description: "List tracked players" },
	{ name: "watchlist", description: "List watched items", shelved: true },
	{
		name: "price",
		description: "Find shops selling an item",
		arg: { name: "item", description: "Item name (e.g. sulfur, ak)", required: true },
		shelved: true,
	},
	{
		name: "find",
		description: "List buy options for an item",
		arg: { name: "item", description: "Item name (e.g. sulfur, ak)", required: true },
		shelved: true,
	},
	{
		name: "compete",
		description: "Cheapest price an item is already selling for, per currency",
		arg: { name: "item", description: "Item name (e.g. mp5a4)", required: true },
		shelved: true,
	},
	{
		name: "track",
		description: "Track a player by name / Steam ID / BM id",
		arg: { name: "player", description: "Name, Steam ID, or BattleMetrics id", required: true },
	},
	{
		name: "untrack",
		description: "Stop tracking a player",
		arg: { name: "player", description: "Name or id", required: true },
	},
	{
		name: "watch",
		description: "Alert when an item gets listed in a vending machine",
		arg: { name: "item", description: "Item name", required: true },
		shelved: true,
	},
	{
		name: "unwatch",
		description: "Stop watching an item",
		arg: { name: "item", description: "Item name", required: true },
		shelved: true,
	},
];

// Build the Discord application-command payload for client.application.commands.set().
// Shelved entries are filtered out here rather than deleted above, so un-shelving is
// one property per line and the registration payload follows on its own.
function toApplicationCommands(specs = SLASH_COMMANDS) {
	return specs.filter((c) => !c.shelved).map((c) => {
		const cmd = { name: c.name, description: c.description };
		if (c.arg) {
			cmd.options = [
				{
					type: STRING_OPTION,
					name: c.arg.name,
					description: c.arg.description,
					required: !!c.arg.required,
				},
			];
		}
		return cmd;
	});
}

// Build the in-game `!command` string from a slash invocation. `argValue` is the option
// value (or null/undefined for no-arg commands); it's trimmed and appended verbatim.
function buildInGameCommand(name, argValue) {
	const arg = (argValue == null ? "" : String(argValue)).trim();
	return arg ? `!${name} ${arg}` : `!${name}`;
}

module.exports = { SLASH_COMMANDS, toApplicationCommands, buildInGameCommand };
