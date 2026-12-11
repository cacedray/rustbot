// POST /camera/ticket and GET /camera/stats on the REST server, and the camera
// stream's own server: /camera/stream goes to the hub, everything else is 404.
// The REST server must keep NO upgrade listener (see cameraStreamServer.js):
// the last test pins what an "Upgrade: h2c" request does to it. Loopback only.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");
const WebSocket = require("ws");
const addCameraRoute = require("./camera.js");
const { startCameraStream, cameraStreamPort } = require("../../camera/cameraStreamServer.js");
const { parseTicketBody } = addCameraRoute;

const KEY = "k".repeat(32);

function serve(botManager) {
	const app = express();
	app.use(express.json());
	app.use("/camera", addCameraRoute(botManager));
	const server = http.createServer(app);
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

test("routes, and the stream server's upgrades", async () => {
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

		// The backend's HTTP client offers "Upgrade: h2c" on plain requests. With no
		// upgrade listener on the REST server that is an ordinary request; with one
		// (the first camera build) it never reached express and answered 404.
		res = await new Promise((resolve, reject) => {
			const req = http.request(
				{ host: "127.0.0.1", port, path: "/camera/stats", headers: { Connection: "Upgrade, HTTP2-Settings", Upgrade: "h2c", "HTTP2-Settings": "AAEAAEAAAAIAAAABAAMAAABkAAQBAAAAAAUAAEAA" } },
				(r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => resolve({ status: r.statusCode, body: b })); },
			);
			req.on("upgrade", (r) => resolve({ status: r.statusCode, body: "" }));
			req.on("error", reject);
			req.end();
		});
		assert.equal(res.status, 200, "an h2c offer is still a plain REST call");
		assert.equal(JSON.parse(res.body).tickets, 1);

		const stream = startCameraStream(botManager.camera, { port: 0, host: "127.0.0.1" });
		await new Promise((resolve) => stream.on("listening", resolve));
		const sport = stream.address().port;
		try {
			assert.equal(await upgrade(sport, "/camera/stream?ticket=x"), 401);
			assert.deepEqual(upgrades, ["/camera/stream?ticket=x"], "the camera path reaches the hub");
			assert.equal(await upgrade(sport, "/bots/status"), 404);
			assert.equal(await upgrade(sport, "/stats", { "x-bot-key": KEY }), 404, "the control key opens nothing here");
			assert.equal(await upgrade(sport, "/camera/streamX"), 404);
			assert.equal(upgrades.length, 1);
			assert.equal((await fetch(`http://127.0.0.1:${sport}/camera/stats`)).status, 404, "no REST on the stream port");
		} finally {
			stream.close();
		}
	} finally {
		server.close();
	}
});

test("cameraStreamPort: CAMERA_STREAM_PORT, else 2267", () => {
	assert.equal(cameraStreamPort({}), 2267);
	assert.equal(cameraStreamPort({ CAMERA_STREAM_PORT: "3000" }), 3000);
	assert.equal(cameraStreamPort({ CAMERA_STREAM_PORT: "junk" }), 2267);
});
