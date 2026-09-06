const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const addDiscordRoute = require("./discord.js");

// The connector's half of the Discord split. These routes replaced in-process
// method calls, so the thing worth pinning is the CONTRACT the bridge codes
// against: what shapes come back, and that a not-running bot is a normal answer
// rather than an error.

function serve(botManager) {
	const app = express();
	app.use(express.json());
	app.use("/discord", addDiscordRoute(botManager));
	return new Promise((resolve) => {
		const server = app.listen(0, () => resolve({ server, port: server.address().port }));
	});
}

const stub = (over = {}) => ({
	getBotByChannel: () => null,
	handleDiscordCommand: () => {},
	relayDiscordChat: () => {},
	bindChannelToBot: () => true,
	rest: {
		pairWithToken: async () => "someUser",
		getBotIdByServerNameAndDiscordId: async () => "bot-1",
	},
	...over,
});

async function call(port, path, opts = {}) {
	const res = await fetch(`http://127.0.0.1:${port}${path}`, {
		method: opts.body ? "POST" : "GET",
		headers: { "Content-Type": "application/json" },
		body: opts.body ? JSON.stringify(opts.body) : undefined,
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}

test("botByChannel answers a small DTO, not the live bot", async () => {
	const bot = { botId: "b1", serverName: "My Server", rustplus: {}, feed: {}, secret: "nope" };
	const { server, port } = await serve(stub({ getBotByChannel: () => bot }));
	const r = await call(port, "/discord/botByChannel?channelId=c1");
	// Exactly two fields: the bridge only reads serverName, and the live object
	// carries sockets and credentials that must not cross the boundary.
	assert.deepStrictEqual(r.body, { botId: "b1", serverName: "My Server" });
	server.close();
});

test("botByChannel answers null for an unbound channel", async () => {
	const { server, port } = await serve(stub());
	const r = await call(port, "/discord/botByChannel?channelId=nope");
	assert.strictEqual(r.body, null);
	server.close();
});

test("a command reaches the manager with channel, text, sender and author id", async () => {
	const seen = [];
	const { server, port } = await serve(
		stub({ handleDiscordCommand: (...a) => seen.push(a) }),
	);
	const r = await call(port, "/discord/command", {
		body: { channelId: "c1", command: "!pop", sender: "nils", discordId: "111" },
	});
	assert.strictEqual(r.status, 200);
	// The author's Discord id rides along for the grant commands (!trust,
	// !auth, ...); ordinary commands ignore it. An older bridge that omits it
	// still dispatches — the id just arrives undefined.
	assert.deepStrictEqual(seen, [["c1", "!pop", "nils", "111"]]);
	const withoutId = await call(port, "/discord/command", {
		body: { channelId: "c1", command: "!pop", sender: "nils" },
	});
	assert.strictEqual(withoutId.status, 200);
	assert.deepStrictEqual(seen[1], ["c1", "!pop", "nils", undefined]);
	server.close();
});

test("plain chat is relayed with sender and text", async () => {
	const seen = [];
	const { server, port } = await serve(stub({ relayDiscordChat: (...a) => seen.push(a) }));
	await call(port, "/discord/chat", { body: { channelId: "c1", sender: "nils", text: "hi" } });
	assert.deepStrictEqual(seen, [["c1", "nils", "hi"]]);
	server.close();
});

test("bind reports false for a bot that is not running, as a 200", async () => {
	const { server, port } = await serve(stub({ bindChannelToBot: () => false }));
	const r = await call(port, "/discord/bind", { body: { botId: "b1", channelId: "c1" } });
	// Not an error: the bridge renders this as "start the bot, then try again".
	assert.strictEqual(r.status, 200);
	assert.deepStrictEqual(r.body, { ok: false });
	server.close();
});

test("missing fields are rejected rather than passed on as undefined", async () => {
	const { server, port } = await serve(stub());
	assert.strictEqual((await call(port, "/discord/command", { body: { channelId: "c1" } })).status, 400);
	assert.strictEqual((await call(port, "/discord/chat", { body: { channelId: "c1" } })).status, 400);
	assert.strictEqual((await call(port, "/discord/bind", { body: { botId: "b" } })).status, 400);
	server.close();
});

test("a backend failure on pair is a 502, not a crash", async () => {
	const { server, port } = await serve(
		stub({ rest: { pairWithToken: async () => { throw new Error("backend down"); } } }),
	);
	const r = await call(port, "/discord/pair", { body: { token: "t", discordId: "d" } });
	assert.strictEqual(r.status, 502);
	assert.strictEqual(r.body.ok, false);
	server.close();
});

test("botIdByName passes the resolved id through, and null when unowned", async () => {
	let s1 = await serve(stub());
	let r = await call(s1.port, "/discord/botIdByName?serverName=My%20Server&discordId=d1");
	assert.deepStrictEqual(r.body, { botId: "bot-1" });
	s1.server.close();

	s1 = await serve(stub({ rest: { getBotIdByServerNameAndDiscordId: async () => "" } }));
	r = await call(s1.port, "/discord/botIdByName?serverName=Other&discordId=d1");
	// Empty body from the backend means "paired, but you own no such server" —
	// the bridge tells those apart and must not see an empty string.
	assert.deepStrictEqual(r.body, { botId: null });
	s1.server.close();
});

test("botByChannel names the caller's role on the bound bot when asked about a Discord id", async () => {
	// !switch lets the incumbent's owner or officer move the channel without
	// Manage Channels; the bridge learns which one the typist is from here,
	// through the same resolveRole gate the grant commands use.
	const bot = {
		botId: "b1",
		serverName: "My Server",
		auth: { ownerDiscordId: "owner-1", officerDiscordIds: ["officer-1"] },
	};
	const { server, port } = await serve(stub({ getBotByChannel: () => bot }));
	const owner = await call(port, "/discord/botByChannel?channelId=c1&discordId=owner-1");
	const officer = await call(port, "/discord/botByChannel?channelId=c1&discordId=officer-1");
	const stranger = await call(port, "/discord/botByChannel?channelId=c1&discordId=nobody");
	assert.strictEqual(owner.body.callerRole, "owner");
	assert.strictEqual(officer.body.callerRole, "officer");
	assert.strictEqual(stranger.body.callerRole, "guest");
	// Without a discordId the DTO stays exactly the two fields it always was.
	const plain = await call(port, "/discord/botByChannel?channelId=c1");
	assert.deepStrictEqual(plain.body, { botId: "b1", serverName: "My Server" });
	server.close();
});
