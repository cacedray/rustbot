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

// botsWithTeamMember: the batched form of the same read. The backend's
// one-Rustbot-per-team rule and its FCM teammate routing used to ask this one
// bot at a time over HTTP — up to twenty blocking calls per alarm on a busy
// server (readiness audit, 2026-07-27).

function managerWithTeams(teams) {
	const manager = new BotManager();
	for (const [botId, steamIds] of Object.entries(teams)) {
		manager.runningServers[botId] = steamIds === null
			? { botId } // running, but no team poll has landed yet
			: {
					botId,
					teamInfo: {
						members: steamIds.map((id) => ({ steamId: long(id), name: id })),
					},
				};
	}
	return manager;
}

test("botsWithTeamMember answers the whole candidate list in candidate order", () => {
	const manager = managerWithTeams({
		"bot-a": ["1", "2"],
		"bot-b": ["3"],
		"bot-c": ["2", "9"],
	});
	assert.deepEqual(
		manager.botsWithTeamMember("2", ["bot-c", "bot-b", "bot-a"]),
		["bot-c", "bot-a"],
		"order follows the candidates, not the registry - the backend takes the first",
	);
	assert.deepEqual(manager.botsWithTeamMember("3", ["bot-a", "bot-b"]), ["bot-b"]);
	assert.deepEqual(manager.botsWithTeamMember("77", ["bot-a", "bot-b"]), []);
});

test("botsWithTeamMember ignores bots that are down or have no team poll yet", () => {
	const manager = managerWithTeams({ "bot-a": null, "bot-b": ["5"] });
	assert.deepEqual(
		manager.botsWithTeamMember("5", ["bot-a", "gone", "bot-b"]),
		["bot-b"],
	);
});

test("botsWithTeamMember with no candidate list considers every running bot", () => {
	const manager = managerWithTeams({ "bot-a": ["4"], "bot-b": ["5"] });
	assert.deepEqual(manager.botsWithTeamMember("5", []), ["bot-b"]);
	assert.deepEqual(manager.botsWithTeamMember("5"), ["bot-b"]);
});

test("botsWithTeamMember without a steamId matches nothing", () => {
	const manager = managerWithTeams({ "bot-a": ["4"] });
	// A legacy password account has no steamId - it must never match a team,
	// and must certainly never match a member whose id stringifies oddly.
	assert.deepEqual(manager.botsWithTeamMember(null, ["bot-a"]), []);
	assert.deepEqual(manager.botsWithTeamMember("", ["bot-a"]), []);
});
