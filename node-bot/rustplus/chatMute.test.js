const { test } = require("node:test");
const assert = require("node:assert/strict");
const { stepChatSend, CHAT_MUTE_AFTER_REJECTS } = require("./chatMute.js");
const RustPlusBot = require("./RustPlusBot.js");

// --- the pure state machine ---

test("one rejection is a hiccup, the second arms the mute, success lifts it", () => {
	const T = 1000;
	let s = { active: false, rejects: 0, since: 0 };

	let r = stepChatSend(s, false, T);
	assert.equal(r.event, null, "a lone rejection must not alarm anyone");
	assert.equal(r.next.active, false);

	r = stepChatSend(r.next, false, T + 10);
	assert.equal(r.event, "muted", "second consecutive rejection = the server means it");
	assert.equal(r.next.active, true);
	assert.equal(r.next.since, T + 10);

	r = stepChatSend(r.next, false, T + 20);
	assert.equal(r.event, null, "already muted - no repeat notice");
	assert.equal(r.next.since, T + 10, "since keeps the original mute moment");

	r = stepChatSend(r.next, true, T + 30);
	assert.equal(r.event, "unmuted");
	assert.deepEqual(r.next, { active: false, rejects: 0, since: 0 });
});

test("a success between rejections resets the count - no mute from scattered one-offs", () => {
	let s = { active: false, rejects: 0, since: 0 };
	s = stepChatSend(s, false, 1).next;
	s = stepChatSend(s, true, 2).next;
	const r = stepChatSend(s, false, 3);
	assert.equal(r.event, null);
	assert.equal(r.next.rejects, 1);
});

test("undefined state (constructor-skipping stubs) is treated as clean", () => {
	const r = stepChatSend(undefined, false, 5);
	assert.equal(r.next.rejects, 1);
	assert.equal(r.event, null);
});

// --- the _sendRaw flow: detection, notices, and the Discord fallback mirror ---
// Object.create harness like deviceFlow.test.js: no socket, no backend. The
// fake sendTeamMessage records each callback so tests deliver the server's
// verdict (message_not_sent vs ok) by hand.

function makeBot({ discordChannel = "chan1" } = {}) {
	const bot = Object.create(RustPlusBot.prototype);
	bot.botId = "b1";
	bot.log = { info() {}, warn() {}, error() {} };
	bot.serverName = "Rustafied EU Long";
	bot.playerId = "76561198000001001";
	bot.teamInfo = {
		members: [
			{ steamId: "76561198000001001", name: "test player one" },
			{ steamId: "76561198000001002", name: "testplayer2" },
		],
	};
	bot.discordChannel = discordChannel;
	bot.chatMute = { active: false, rejects: 0, since: 0 };
	bot.outboundSent = new Map();
	bot.botSends = { remember() {} };
	bot.relaySends = { remember() {} };
	bot.pendingCbs = [];
	bot.rustplus = {
		websocket: {},
		isConnected: () => true,
		sendTeamMessage: (text, cb) => bot.pendingCbs.push({ text, cb }),
	};
	bot.discordPosts = [];
	bot.systemRows = [];
	bot.botManager = {
		sendMessageToBoundChannels: (ch, msg) => bot.discordPosts.push(msg),
		logChat: (id, row) => {
			if (row.kind === "system") bot.systemRows.push(row.message);
		},
	};
	return bot;
}

const REJECT = { response: { error: { error: "message_not_sent" } } };
const OK = { response: {} };
const answerAll = (bot, verdict) => {
	const cbs = bot.pendingCbs.splice(0);
	for (const { cb } of cbs) cb(verdict);
};

test("a refusing server is announced ONCE and refused announcements mirror to Discord", () => {
	const bot = makeBot();

	bot.sendTeamMessage("Heli spawned in Top Middle");
	answerAll(bot, REJECT); // rejection #1: quiet
	assert.deepEqual(bot.discordPosts, []);

	bot.sendTeamMessage("Patrol Helicopter down in K15");
	answerAll(bot, REJECT); // rejection #2: mute + notice + this line mirrored
	assert.equal(bot.discordPosts.length, 2);
	assert.equal(bot.discordPosts[0], "Patrol Helicopter down in K15");
	assert.match(bot.discordPosts[1], /refusing the bot's team-chat messages/);
	assert.match(
		bot.discordPosts[1],
		/test player one \(the account the bot is paired through\) is offline/,
	);
	assert.equal(bot.systemRows.length, 1);
	assert.match(bot.systemRows[0], /refusing bot chat/);

	bot.sendTeamMessage("testplayer2 died in R7");
	answerAll(bot, REJECT); // muted: mirrored, NO second notice
	assert.equal(bot.discordPosts[2], "testplayer2 died in R7");
	assert.equal(bot.discordPosts.length, 3);
	assert.equal(bot.systemRows.length, 1, "notice fires once per mute");
});

test("the first accepted send lifts the mute and says so", () => {
	const bot = makeBot();
	bot.sendTeamMessage("line one");
	answerAll(bot, REJECT);
	bot.sendTeamMessage("line two");
	answerAll(bot, REJECT); // muted
	bot.discordPosts.length = 0;
	bot.systemRows.length = 0;

	bot.sendTeamMessage("line three");
	answerAll(bot, OK);
	assert.equal(bot.discordPosts.length, 1);
	assert.match(bot.discordPosts[0], /In-game chat is accepted again/);
	assert.match(bot.systemRows[0], /accepts bot chat again/);
	assert.equal(bot.chatMute.active, false);

	bot.sendTeamMessage("line four");
	answerAll(bot, OK); // healthy again: no more posts
	assert.equal(bot.discordPosts.length, 1);
});

test("no bound Discord channel: system rows still record the mute, nothing crashes", () => {
	const bot = makeBot({ discordChannel: "" });
	bot.sendTeamMessage("a");
	answerAll(bot, REJECT);
	bot.sendTeamMessage("b");
	answerAll(bot, REJECT);
	assert.deepEqual(bot.discordPosts, []);
	assert.equal(bot.systemRows.length, 1);
	assert.equal(bot.chatMute.active, true);
});

test("an unknown identity falls back to generic wording", () => {
	const bot = makeBot();
	bot.teamInfo = null; // no team poll landed yet
	bot.sendTeamMessage("a");
	answerAll(bot, REJECT);
	bot.sendTeamMessage("b");
	answerAll(bot, REJECT);
	assert.match(
		bot.discordPosts[1],
		/some servers block team chat while the paired account is offline/,
	);
});

test("a caller-supplied callback still sees the response and still feeds the detector", () => {
	const bot = makeBot();
	const seen = [];
	bot.sendTeamMessage("tracked reply", (resp) => seen.push(resp));
	answerAll(bot, REJECT);
	bot.sendTeamMessage("tracked reply 2", (resp) => seen.push(resp));
	answerAll(bot, REJECT);
	assert.equal(seen.length, 2, "caller callback untouched");
	assert.equal(bot.chatMute.active, true, "detector counted both");
});
