// POST /camera/ticket, GET /camera/stats, and RestHandler's upgrade handling:
// /camera/stream goes to the hub, every other upgrade is refused as before
// (401 without the control key, 404 with it). Loopback only.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const WebSocket = require("ws");
const addCameraRoute = require("./camera.js");
const RestHandler = require("../RestHandler.js");
const { parseTicketBody } = addCameraRoute;

const KEY = "k".repeat(32);

function serve(botManager) {
	const app = express();
	app.use(express.json());
	app.use("/camera", addCameraRoute(botManager));
	const server = http.createServer(app);
	// RestHandler's upgrade handler, on a stand-in `this`.
	const self = { botManager, controlKey: KEY };
	server.on("upgrade", (req, socket, head) => RestHandler.prototype.handleUpgrade.call(self, req, socket, head));
	return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

const upgrade = (port, path, headers = {}) =>
	new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
		ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
		ws.on("open", () => {
			ws.close();
			resolve(101);
		});
		ws.on("error", () => resolve("error"));
	});

test("parseTicketBody: botId and user required; serverId and authToken may be null", () => {
	assert.equal(parseTicketBody({}), null);
	assert.equal(parseTicketBody({ botId: "b" }), null);
	assert.deepEqual(
		parseTicketBody({ botId: "b", user: "u", serverId: null, steam: "765", token: "-5", name: "S", authToken: null }),
		{ botId: "b", user: "u", identity: { serverId: null, steam: "765", token: "-5", name: "S", authToken: null } },
	);
});

test("routes and upgrades", async () => {
	const issued = [];
	const upgrades = [];
	const botManager = {
		camera: {
			issueTicket(p) {
				issued.push(p);
				return { ticket: "t", expiresInMs: 60000 };
			},
			stats: () => ({ sessions: 0, viewers: 0, tickets: 1, bots: {} }),
			handleUpgrade(req, socket) {
				upgrades.push(req.url);
				socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n");
			},
		},
	};
	const { server, port } = await serve(botManager);
	try {
		const post = (body) =>
			fetch(`http://127.0.0.1:${port}/camera/ticket`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		let res = await post({ botId: "b1", user: "alice", serverId: "g", steam: "765", token: "-5", authToken: "a.b" });
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ticket: "t", expiresInMs: 60000 });
		assert.equal(issued[0].identity.authToken, "a.b");
		res = await post({ user: "alice" });
		assert.equal(res.status, 400);
		res = await fetch(`http://127.0.0.1:${port}/camera/stats`);
		assert.equal((await res.json()).tickets, 1);

		assert.equal(await upgrade(port, "/camera/stream?ticket=x"), 401);
		assert.deepEqual(upgrades, ["/camera/stream?ticket=x"], "the camera path reaches the hub");
		assert.equal(await upgrade(port, "/bots/status"), 401, "no key: refused as before");
		assert.equal(await upgrade(port, "/stats", { "x-bot-key": KEY }), 404, "with the key: still no upgrade");
		assert.equal(await upgrade(port, "/camera/streamX"), 401);
		assert.equal(upgrades.length, 1);
	} finally {
		server.close();
	}
});
