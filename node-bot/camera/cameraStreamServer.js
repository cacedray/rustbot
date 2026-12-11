// The camera page's websocket gets a port of its own (CAMERA_STREAM_PORT, 2267).
//
// It was first hung on the REST port's HTTP server, and that broke every call the
// backend makes: Node hands ANY request carrying an Upgrade header to the
// 'upgrade' listener once one exists, and the backend's HTTP client offers
// "Upgrade: h2c" on its plain requests. Found on dev 2026-12-11: /bots/running
// and /camera/ticket both answered 404 from the upgrade handler instead of
// reaching express. The REST server therefore has no upgrade listener at all,
// exactly as before the camera existed.
//
// This server speaks nothing but the one websocket: any plain request is 404,
// any upgrade that is not exactly /camera/stream is refused, and the stream
// itself is authorised by the hub's single-use ticket (docs/camera.md 4.2).
const http = require("http");
const { refuseUpgrade } = require("./cameraHub.js");

const CAMERA_STREAM_PATH = "/camera/stream";
const DEFAULT_PORT = 2267;

function cameraStreamPort(env = process.env) {
	const n = Number.parseInt(env.CAMERA_STREAM_PORT, 10);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

// hub: the CameraHub (handleUpgrade). Returns the listening http.Server.
function startCameraStream(hub, { port = cameraStreamPort(), host, log } = {}) {
	const server = http.createServer((req, res) => {
		res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
		res.end('{"error":"not found"}');
	});
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => {});
		let pathname = null;
		try {
			pathname = new URL(req.url, "http://node-bot").pathname;
		} catch {
			pathname = null;
		}
		if (pathname === CAMERA_STREAM_PATH && /^websocket$/i.test(String(req.headers.upgrade || ""))) {
			hub.handleUpgrade(req, socket, head);
			return;
		}
		refuseUpgrade(socket, 404, { error: "not found" });
	});
	server.on("error", (err) => {
		if (log) log.error(`camera stream server: ${err && err.message}`);
	});
	server.listen(port, host, () => {
		if (log) log.info(`camera stream listening on port ${server.address().port}`);
	});
	return server;
}

module.exports = { startCameraStream, cameraStreamPort, CAMERA_STREAM_PATH, DEFAULT_PORT };
