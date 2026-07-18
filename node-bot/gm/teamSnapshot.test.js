// getTeamSnapshot: admin read-through of the per-bot team-info poll.
const test = require("node:test");
const assert = require("node:assert");

const BotManager = require("./BotManager.js");

// Long-ish stand-in: protobuf steamIds stringify via toString(), same as here.
const long = (s) => ({ toString: () => s });

test("getTeamSnapshot is null for unknown bots and bots without a poll yet", () => {
	const manager = new BotManager();
	assert.equal(manager.getTeamSnapshot("nope"), null);
	manager.runningServers["bot-1"] = { botId: "bot-1" }; // no teamInfo yet
	assert.equal(manager.getTeamSnapshot("bot-1"), null);
});

test("getTeamSnapshot maps members and leader to plain strings/bools", () => {
	const manager = new BotManager();
	manager.runningServers["bot-1"] = {
		botId: "bot-1",
		teamInfo: {
			leaderSteamId: long("76500000000000001"),
			members: [
				{ steamId: long("76500000000000001"), name: "Nils", isOnline: true, isAlive: true },
				{ steamId: long("76500000000000002"), name: "Marlo", isOnline: false, isAlive: false },
			],
		},
	};
	assert.deepEqual(manager.getTeamSnapshot("bot-1"), {
		leaderSteamId: "76500000000000001",
		members: [
			{ steamId: "76500000000000001", name: "Nils", isOnline: true, isAlive: true },
			{ steamId: "76500000000000002", name: "Marlo", isOnline: false, isAlive: false },
		],
	});
});
