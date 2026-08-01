const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PermissionFlagsBits } = require("discord.js");
const DiscordBotCommands = require("./commands/DiscordBotCommands.js");

// !switch authorized the named SERVER and nothing else, so anyone who could post
// in a guild channel could point it at their own bot. The incumbent's binding is
// nulled in Mongo, the owner's raid alerts stop with no notice, and everything
// typed in that channel is relayed live into the attacker's Rust team chat. The
// attacker needed nothing but the name of their own server.

function rig({ permissions = [], guild = {}, member = undefined } = {}) {
	const sent = [];
	const bound = [];
	const channel = { id: "c1" };
	const message = {
		channelId: "c1",
		channel,
		guild,
		author: { id: "mallory" },
		content: "!switch mallory-srv",
		member:
			member === undefined
				? {
						permissionsIn: () => ({
							has: (flag) => permissions.includes(flag),
						}),
					}
				: member,
	};
	const commands = new DiscordBotCommands(
		{ channels: { fetch: async () => ({ send: (c) => sent.push(c) }) } },
		{
			rest: { getBotIdByServerNameAndDiscordId: async () => "bot-mallory" },
			getBotByChannel: async () => null,
			bindChannelToBot: async (botId, channelId) => {
				bound.push([botId, channelId]);
				return true;
			},
		},
	);
	return { commands, message, sent, bound };
}

const flush = () => new Promise((r) => setTimeout(r, 5));

test("a member with no channel permission cannot switch the binding", async () => {
	const { commands, message, bound } = rig({ permissions: [] });

	commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
});

test("the refusal names the permission that is missing", async () => {
	const { commands, message, sent } = rig({ permissions: [] });

	commands.switch(message, "mallory-srv");
	await flush();

	assert.equal(sent.length, 1);
	assert.match(sent[0], /Manage Channels/);
});

test("a channel manager may still bind and switch", async () => {
	const { commands, message, bound } = rig({
		permissions: [PermissionFlagsBits.ManageChannels],
	});

	commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, [["bot-mallory", "c1"]]);
});

test("plain !bind is gated by the same check", async () => {
	const { commands, message, bound } = rig({ permissions: [] });

	await commands.bind(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
});

test("a DM has nobody else in it to protect", async () => {
	const { commands, message, bound } = rig({ guild: null, member: null });

	commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, [["bot-mallory", "c1"]]);
});

test("an uncached member is refused rather than guessed at", async () => {
	const { commands, message, bound } = rig({ member: null });

	commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
});

test("a permission lookup that throws refuses the bind", async () => {
	const { commands, message, bound } = rig({
		member: {
			permissionsIn: () => {
				throw new Error("channel not cached");
			},
		},
	});

	commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
});
