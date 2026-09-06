const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PermissionFlagsBits } = require("discord.js");
const DiscordBotCommands = require("./commands/DiscordBotCommands.js");

// !switch authorized the named SERVER and nothing else, so anyone who could post
// in a guild channel could point it at their own bot. The incumbent's binding is
// nulled in Mongo, the owner's raid alerts stop with no notice, and everything
// typed in that channel is relayed live into the attacker's Rust team chat. The
// attacker needed nothing but the name of their own server.

function rig({ permissions = [], guild = {}, member = undefined, incumbent = null } = {}) {
	const sent = [];
	const bound = [];
	const asked = [];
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
			getBotByChannel: async (channelId, discordId) => {
				asked.push([channelId, discordId]);
				return incumbent;
			},
			bindChannelToBot: async (botId, channelId) => {
				bound.push([botId, channelId]);
				return true;
			},
		},
	);
	return { commands, message, sent, bound, asked };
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

// A team that changes server wants its Discord channel to follow. The people
// who may move it WITHOUT Manage Channels are exactly the people the bound
// bot's owner already trusts with that bot: the owner and their officers, the
// same role gate the grant commands use. A guest on that bot, a stranger, or
// an unbound channel still needs the Discord permission, so the attack above
// stays closed.

const logansBot = (callerRole) => ({ botId: "bot-logan", serverName: "logan-srv", callerRole });

test("the owner of the server linked here may switch without Manage Channels", async () => {
	const { commands, message, bound } = rig({ permissions: [], incumbent: logansBot("owner") });

	await commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, [["bot-mallory", "c1"]]);
});

test("an officer of that server's owner may switch too", async () => {
	const { commands, message, bound } = rig({ permissions: [], incumbent: logansBot("officer") });

	await commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, [["bot-mallory", "c1"]]);
});

test("a guest on the linked server still needs Manage Channels, and is told the other way in", async () => {
	const { commands, message, bound, sent } = rig({ permissions: [], incumbent: logansBot("guest") });

	await commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
	assert.equal(sent.length, 1);
	assert.match(sent[0], /Manage Channels/);
	assert.match(sent[0], /owner of "logan-srv", or one of their officers/);
});

test("an unbound channel has nobody to vouch, so !switch is gated like !bind", async () => {
	const { commands, message, bound, sent } = rig({ permissions: [], incumbent: null });

	await commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(bound, []);
	assert.doesNotMatch(sent[0], /officers/);
});

test("the bridge asks the connector about the person typing, not just the channel", async () => {
	const { commands, message, asked } = rig({ permissions: [], incumbent: logansBot("owner") });

	await commands.switch(message, "mallory-srv");
	await flush();

	assert.deepEqual(asked, [["c1", "mallory"]]);
});
