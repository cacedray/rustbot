const express = require("express");
const cors = require("cors");
const { makeLog } = require("../util/log.js");

const addServerRoute = require("./routes/bots");
const addUserRoute = require("./routes/user");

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
		this.app = express();
		// The API is only reachable inside the compose network (no host port);
		// cors stays permissive for local tooling.
		this.app.use(cors({ origin: "*" }));
		this.app.use(express.json());
		this.createRoutes();
		this.startListen(port);
		this.connectBackend().then(() => {
			this.startTokenRefreshTimer();
		});
		this.botManager.setRest(this);
	}

	createRoutes() {
		this.app.use("/bots", addServerRoute(this.botManager));
		this.app.use("/user", addUserRoute(this.botManager));
		// Runtime snapshot for the admin panel (proxied by the backend's /admin/runtime).
		this.app.get("/stats", (req, res) => {
			try {
				res.json(this.botManager.getRuntimeStats());
			} catch (err) {
				res.status(500).json({ error: "stats failed" });
			}
		});
		// Liveness for the compose healthcheck / uptime monitors: cheap fields only.
		this.app.get("/healthz", (req, res) => {
			res.json({
				ok: true,
				uptimeSec: Math.floor(process.uptime()),
				backendConnected: !!this.token,
				bots: this.botManager.getStatus().length,
				fcmConnections: Object.keys(this.botManager.fcmConnections).length,
			});
		});
	}

	startListen(port) {
		this.app.listen(port, () => {
			log.info(`control API listening on port ${port}`);
		});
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

	addBotFromFCM(ip, port, steam, token, userId) {
		return this.tryBool(
			"POST",
			"/bots/newFromFCM?userId=" + userId,
			{ ip, port, steam, token },
			"addBotFromFCM",
		);
	}

	getBotIdbyServerIpAndUserId(bodyJson, userId) {
		return this.mustData(
			"GET",
			"/bots/getIdByServerAndUserId?serverIp=" +
				encodeURIComponent(bodyJson.ip) +
				"&userId=" +
				userId,
			undefined,
			"getBotIdbyServerIpAndUserId",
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

	pairAccount(discordId, username) {
		return this.mustData(
			"POST",
			"/discord/pairAccount",
			{ discordId, username },
			"pairAccount",
		);
	}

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

module.exports = RestHandler;
