const express = require("express");
const cors = require("cors");
const { makeLog } = require("../util/log.js");
const {
	requireControlKey,
	matches: matchesControlKey,
	HEADER: CONTROL_HEADER,
} = require("../util/controlKey.js");

const addServerRoute = require("./routes/bots");
const addUserRoute = require("./routes/user");
const addDiscordRoute = require("./routes/discord");
const addRelayRoute = require("./routes/relay");
const addCameraRoute = require("./routes/camera");
const { refuseUpgrade } = require("../camera/cameraHub.js");

// The one websocket on this port: the camera page's stream (docs/camera.md 4.2).
const CAMERA_STREAM_PATH = "/camera/stream";

const username = process.env.BACKEND_USERNAME;
const password = process.env.BACKEND_PASSWORD;
const url = process.env.BACKEND_URL;
const port = process.env.APPLICATION_PORT;

const log = makeLog("rest");

// A hung backend must never wedge a bot flow that awaits one of these calls.
const REQUEST_TIMEOUT_MS = 10000;

// Client for the java-backend (source of truth for bots/devices/pairings) plus
// the express control surface the backend drives.
//
// Every backend call goes through request() — one place for auth, JSON,
// timeout and 401-relogin — and each public method keeps ONE of three
// contracts, chosen per call site:
//   tryBool  -> resolves true only when the change persisted (never throws)
//   tryData  -> resolves the payload or undefined (never throws)
//   mustData -> resolves the payload or REJECTS (callers reply with the error)
class RestHandler {
	token;
	tokenRefreshInterval = process.env.TOKEN_REFRESH_INTERVAL_HOURS
		? parseInt(process.env.TOKEN_REFRESH_INTERVAL_HOURS) * 60 * 60 * 1000
		: 23 * 60 * 60 * 1000; // default 23 hours
	tokenRefreshTimer = null;
	reloginInFlight = false;

	constructor(botManager) {
		this.botManager = botManager;
		// Read (and validate) before anything starts listening — an unset key is a
		// misconfiguration we refuse to run with, not something to warn about and
		// carry on from.
		this.controlKey = requireControlKey();
		this.app = express();
		// CORS stays permissive because the control key, not the origin, is what
		// authorizes a call — a browser preflight was never the thing protecting
		// this API.
		this.app.use(cors({ origin: "*" }));
		this.app.use(express.json());
		this.createRoutes();
		this.startListen(port);
		this.botManager.setRest(this);
		this.connectBackend().then(() => {
			this.startTokenRefreshTimer();
			// The relay gate starts CLOSED and stays closed until its persisted
			// state has been read (docs/rustplus-relay.md section 4). First read
			// right after login; BotManager retries every 30s on failure.
			this.botManager.loadRelayGate();
		});
	}

	createRoutes() {
		// Registered FIRST and left unauthenticated: the compose healthcheck curls
		// it from inside the container, and it exposes counters only — nothing that
		// names or controls a bot.
		this.app.get("/healthz", (req, res) => {
			// connected/down ride along so an external monitor can tell "900 of
			// 1000 bots disconnected" from healthy — the bare bot count passed
			// either way. `ok` itself stays liveness-only on purpose: the compose
			// healthcheck must not restart-loop the process over a game server
			// being down.
			const health = this.botManager.health();
			res.json({
				ok: true,
				uptimeSec: Math.floor(process.uptime()),
				backendConnected: !!this.token,
				bots: health.bots,
				connected: health.connected,
				down: health.down,
				fcmConnections: Object.keys(this.botManager.fcmConnections).length,
			});
		});

		// Everything below this line drives real bots. Express applies middleware
		// in registration order, so the gate must sit above the routes it guards.
		this.app.use((req, res, next) => {
			if (matchesControlKey(req.get(CONTROL_HEADER), this.controlKey)) {
				return next();
			}
			log.warn(
				`rejected unauthenticated ${req.method} ${req.originalUrl} from ${req.ip}`,
			);
			res.status(401).json({ error: "control key required" });
		});

		this.app.use("/bots", addServerRoute(this.botManager));
		this.app.use("/user", addUserRoute(this.botManager));
		// The Discord bridge container's side of the split — behind the same
		// control-key gate as everything else on this port.
		this.app.use("/discord", addDiscordRoute(this.botManager));
		// The relay dead switch: GET /relay/gate, POST /relay/rearm, POST /relay/trip.
		this.app.use("/relay", addRelayRoute(this.botManager));
		// The camera page: POST /camera/ticket, GET /camera/stats.
		this.app.use("/camera", addCameraRoute(this.botManager));
		// Runtime snapshot for the admin panel (proxied by the backend's /admin/runtime).
		this.app.get("/stats", (req, res) => {
			try {
				res.json(this.botManager.getRuntimeStats());
			} catch (err) {
				res.status(500).json({ error: "stats failed" });
			}
		});
		// Console tail for the admin panel (proxied by the backend's
		// /admin/console/node). Sits behind the control-key gate above.
		this.app.get("/console", (req, res) => {
			try {
				res.json(require("../util/consoleBuffer.js").snapshot(req.query.lines));
			} catch (err) {
				res.status(500).json({ error: "console snapshot failed" });
			}
		});
	}

	startListen(port) {
		this.server = this.app.listen(port, () => {
			log.info(`control API listening on port ${port}`);
		});
		this.server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
	}

	// Node hands EVERY upgrade request to this listener once one exists (with
	// none, Node 22 ran upgrades through express like plain requests, so they
	// met the control-key gate: 401 {"error":"control key required"}).
	// /camera/stream is the camera page's websocket, authorised by its
	// one-time ticket (a browser cannot send X-Bot-Key). Every other upgrade
	// is refused as before: 401 and the same log line without the key, 404
	// with it (no other route ever upgraded).
	handleUpgrade(req, socket, head) {
		socket.on("error", () => {});
		let pathname = null;
		try {
			pathname = new URL(req.url, "http://node-bot").pathname;
		} catch {
			pathname = null;
		}
		if (pathname === CAMERA_STREAM_PATH && this.botManager.camera) {
			this.botManager.camera.handleUpgrade(req, socket, head);
			return;
		}
		if (!matchesControlKey(req.headers[CONTROL_HEADER], this.controlKey)) {
			log.warn(
				`rejected unauthenticated ${req.method} ${req.url} from ${socket.remoteAddress}`,
			);
			refuseUpgrade(socket, 401, { error: "control key required" });
			return;
		}
		refuseUpgrade(socket, 404, { error: "not found" });
	}

	connectBackend() {
		return new Promise((resolve) => {
			this.attemptLogin((token) => {
				resolve(token);
				this.startTokenRefreshTimer();
			});
		});
	}

	attemptLogin(resolve) {
		fetch(url + "/auth/login", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ username, password }),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.json();
			})
			.then((data) => {
				if (data && data.token) {
					this.token = data.token;
					resolve(this.token);
				} else {
					throw new Error("No token in response");
				}
			})
			.catch((err) => {
				log.warn("backend not available, retrying in 5s...", err.message);
				setTimeout(() => this.attemptLogin(resolve), 5000);
			});
	}

	startTokenRefreshTimer() {
		if (this.tokenRefreshTimer) {
			clearTimeout(this.tokenRefreshTimer);
		}
		this.tokenRefreshTimer = setTimeout(() => {
			this.refreshToken();
		}, this.tokenRefreshInterval);
	}

	refreshToken() {
		this.attemptLogin((token) => {
			this.token = token;
			log.info("JWT token refreshed");
			this.startTokenRefreshTimer();
		});
	}

	// The 23h refresh timer can't help when the token dies early (backend redeploy
	// with a new JWT_SECRET, clock skew): the first rejected call kicks ONE
	// re-login loop; calls keep failing-soft until it lands.
	kickRelogin() {
		if (this.reloginInFlight) return;
		this.reloginInFlight = true;
		log.warn("backend rejected our token - re-logging in");
		this.attemptLogin((token) => {
			this.token = token;
			this.reloginInFlight = false;
			log.info("re-login succeeded");
			this.startTokenRefreshTimer();
		});
	}

	async request(method, path, body) {
		if (!this.token) {
			throw new Error("backend not connected yet");
		}
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const res = await fetch(url + path, {
				method,
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: controller.signal,
			});
			if (res.status === 401 || res.status === 403) {
				this.kickRelogin();
			}
			if (!res.ok) {
				throw new Error(`HTTP ${res.status}`);
			}
			const contentType = res.headers.get("content-type") || "";
			return contentType.includes("application/json")
				? res.json()
				: res.text();
		} finally {
			clearTimeout(timer);
		}
	}

	// true only when the call succeeded — callers announce nothing on false.
	tryBool(method, path, body, opName) {
		return this.request(method, path, body).then(
			() => true,
			(err) => {
				log.warn(`${opName} failed:`, err.message);
				return false;
			},
		);
	}

	// payload or undefined — callers treat undefined as "backend unreachable".
	tryData(method, path, body, opName) {
		return this.request(method, path, body).catch((err) => {
			log.warn(`${opName} failed:`, err.message);
			return undefined;
		});
	}

	// payload or reject — for flows that surface the failure to the user.
	mustData(method, path, body, opName) {
		return this.request(method, path, body).catch((err) => {
			log.warn(`${opName} failed:`, err.message);
			throw err;
		});
	}

	// --- bots / devices ---

	addDevice(botId, deviceId, deviceName) {
		return this.tryBool(
			"POST",
			"/bots/addDevice?botId=" + botId,
			{ deviceId, deviceName },
			"addDevice",
		);
	}

	removeDevice(botId, deviceId) {
		return this.tryBool(
			"POST",
			"/bots/removeDevice?botId=" +
				botId +
				"&deviceId=" +
				encodeURIComponent(deviceId),
			undefined,
			"removeDevice",
		);
	}

	// Wipe cleanup: drop every stored device for this bot in one call.
	clearDevices(botId) {
		return this.tryBool(
			"POST",
			"/bots/clearDevices?botId=" + botId,
			undefined,
			"clearDevices",
		);
	}

	// Per-bot wipe fingerprint (wipeTime/seed/mapSize) — see rustplus/wipeDetect.js.
	// {} means "no baseline yet"; undefined means the backend couldn't be reached
	// (callers must NOT purge on undefined).
	getWipeState(botId) {
		return this.tryData(
			"GET",
			"/bots/getWipeState?botId=" + botId,
			undefined,
			"getWipeState",
		);
	}

	setWipeState(botId, wipeState) {
		return this.tryBool(
			"POST",
			"/bots/setWipeState?botId=" + botId,
			wipeState || {},
			"setWipeState",
		);
	}

	getDevices(botId) {
		return this.tryData(
			"GET",
			"/bots/getDevices?botId=" + botId,
			undefined,
			"getDevices",
		);
	}

	// Device groups (!togglegroup): { groupName -> { devices: [id], on: bool } }.
	getDeviceGroups(botId) {
		return this.tryData(
			"GET",
			"/bots/getDeviceGroups?botId=" + botId,
			undefined,
			"getDeviceGroups",
		);
	}

	setDeviceGroups(botId, deviceGroups) {
		return this.tryBool(
			"POST",
			"/bots/setDeviceGroups?botId=" + botId,
			deviceGroups || {},
			"setDeviceGroups",
		);
	}

	getTrackedPlayers(botId) {
		return this.tryData(
			"GET",
			"/bots/getTrackedPlayers?botId=" + botId,
			undefined,
			"getTrackedPlayers",
		);
	}

	saveTrackedPlayers(botId, trackedPlayers) {
		return this.tryBool(
			"POST",
			"/bots/setTrackedPlayers?botId=" + botId,
			trackedPlayers || {},
			"saveTrackedPlayers",
		);
	}

	// Map groups (dashboard "add group"): { name -> { x, y, members: { bmId: name } } }.
	getTrackedGroups(botId) {
		return this.tryData(
			"GET",
			"/bots/getTrackedGroups?botId=" + botId,
			undefined,
			"getTrackedGroups",
		);
	}

	saveTrackedGroups(botId, trackedGroups) {
		return this.tryBool(
			"POST",
			"/bots/setTrackedGroups?botId=" + botId,
			trackedGroups || {},
			"saveTrackedGroups",
		);
	}

	// Persist the !teamtimes toggle on the bot doc — it comes back to us on
	// every /bots/start payload, which is how the setting survives restarts.
	setTeamTimes(botId, enabled) {
		return this.tryBool(
			"POST",
			"/bots/setTeamTimes?botId=" + botId + "&enabled=" + !!enabled,
			undefined,
			"setTeamTimes",
		);
	}

	// Persist the hibernation clock (epoch ms of the last teammate seen online)
	// on the bot doc — rides back on /bots/start like teamTimes, so a redeploy
	// resumes the 24h countdown instead of restarting it.
	setLastTeamOnline(botId, atMs) {
		return this.tryBool(
			"POST",
			"/bots/setLastTeamOnline?botId=" + botId + "&at=" + Math.round(atMs),
			undefined,
			"setLastTeamOnline",
		);
	}

	// Per-member last-online map ({ steamId: epoch ms }) for the web team
	// panel — full-set replace like trackedPlayers, rides back on /bots/start.
	saveTeamLastOnline(botId, map) {
		return this.tryBool(
			"POST",
			"/bots/setTeamLastOnline?botId=" + botId,
			map || {},
			"saveTeamLastOnline",
		);
	}

	// One line of the bot's chat transcript for the admin panel
	// ({kind, sender, steamId, message}). Strictly best-effort: a down backend
	// only warn-logs, the chat flow itself must never notice.
	logChat(botId, entry) {
		return this.tryBool("POST", "/bots/chatLog?botId=" + botId, entry, "logChat");
	}

	sendNameUpdate(botId, servername) {
		return this.tryBool(
			"POST",
			"/bots/updateName?botId=" + botId,
			{ servername },
			"sendNameUpdate",
		);
	}

	// Body {ip?, port?, steam, token, serverId?, name?} — at least serverId or
	// ip+port (docs/rustplus-relay.md section 7). Absent fields are left out
	// of the JSON rather than sent as empty strings.
	addBotFromFCM(ip, port, steam, token, userId, relay = {}) {
		const body = { steam, token };
		if (ip) body.ip = ip;
		if (port) body.port = port;
		if (relay && relay.serverId) body.serverId = relay.serverId;
		if (relay && relay.name) body.name = relay.name;
		return this.tryBool(
			"POST",
			"/bots/newFromFCM?userId=" + encodeURIComponent(userId),
			body,
			"addBotFromFCM",
		);
	}

	getBotIdbyServerIpAndUserId(bodyJson, userId) {
		const query = fcmRouteQuery(bodyJson, userId);
		if (!query) {
			return Promise.reject(new Error("push carries neither a relay id nor an ip"));
		}
		return this.mustData(
			"GET",
			"/bots/getIdByServerAndUserId?" + query,
			undefined,
			"getBotIdbyServerIpAndUserId",
		);
	}

	// POST /system/authTokenRejected {steamId, iss, status}: the relay refused
	// an account token node believed valid (403). The backend marks that token
	// (identified by its iss claim, epoch SECONDS) rejected and stops handing
	// it out on /bots/start. Carries claims only, never the token. true only
	// when it persisted.
	reportAuthTokenRejected(steamId, iss, status) {
		return this.tryBool(
			"POST",
			"/system/authTokenRejected",
			{ steamId: String(steamId), iss: iss == null ? null : Number(iss), status: Number(status) },
			"reportAuthTokenRejected",
		);
	}

	// --- relay gate (docs/rustplus-relay.md section 4) ---

	// GET /system/relayGate -> {tripped, reason, since, events}. mustData:
	// the caller treats a rejection as "unreadable" and keeps the gate closed.
	getRelayGate() {
		return this.mustData("GET", "/system/relayGate", undefined, "getRelayGate");
	}

	// POST /system/relayGate/trip {reason, events}; the backend raises
	// CRITICAL relay.gate-tripped. true only when it persisted.
	relayGateTrip(reason, events) {
		return this.tryBool(
			"POST",
			"/system/relayGate/trip",
			{ reason, events: Array.isArray(events) ? events : [] },
			"relayGateTrip",
		);
	}

	bindChannelToBot(botId, channelId) {
		return this.mustData(
			"POST",
			"/bots/addDiscordChannel?botId=" +
				botId +
				"&discordChannelId=" +
				channelId,
			undefined,
			"bindChannelToBot",
		);
	}

	// --- discord pairing ---

	// !pair <token> — consume a one-time pairing token issued from the dashboard and link
	// this Discord id to its user. Replays/expired tokens reject server-side.
	pairWithToken(token, discordId) {
		return this.mustData(
			"POST",
			"/discord/pair?token=" +
				encodeURIComponent(token) +
				"&discordId=" +
				encodeURIComponent(discordId),
			undefined,
			"pairWithToken",
		);
	}

	getBotIdByServerNameAndDiscordId(serverName, discordId) {
		return this.mustData(
			"GET",
			"/discord/getIdByName?serverName=" +
				encodeURIComponent(serverName) +
				"&discordId=" +
				discordId,
			undefined,
			"getBotIdByServerNameAndDiscordId",
		);
	}
}

// The query for GET /bots/getIdByServerAndUserId from an FCM push body:
// serverId (the push's `id`) when present, then serverIp (+ serverPort) when
// present; the backend matches serverId first, then ip(+port). Sending the port
// matters: two game servers on the same host used to route every alarm to
// whichever bot matched the ip first, the wrong team's chat. null when the push
// has neither an id nor an ip.
function fcmRouteQuery(bodyJson, userId) {
	const b = bodyJson || {};
	const params = new URLSearchParams();
	if (b.id) params.set("serverId", String(b.id));
	if (b.ip) params.set("serverIp", String(b.ip));
	if (b.ip && b.port) params.set("serverPort", String(b.port));
	if (!params.has("serverId") && !params.has("serverIp")) return null;
	params.set("userId", String(userId));
	return params.toString();
}

module.exports = RestHandler;
module.exports.fcmRouteQuery = fcmRouteQuery;
