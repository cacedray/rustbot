const express = require("express");
const cors = require("cors");

const addServerRoute = require("./routes/bots");
const addUserRoute = require("./routes/user");

const username = process.env.BACKEND_USERNAME;
const password = process.env.BACKEND_PASSWORD;
const url = process.env.BACKEND_URL;
const port = process.env.APPLICATION_PORT;

class RestHandler {
	token;
	tokenRefreshInterval = process.env.TOKEN_REFRESH_INTERVAL_HOURS
		? parseInt(process.env.TOKEN_REFRESH_INTERVAL_HOURS) * 60 * 60 * 1000
		: 23 * 60 * 60 * 1000; // default 23 hours
	tokenRefreshTimer = null;

	constructor(botManager) {
		this.botManager = botManager;
		this.app = express();
		//TODO: CHANGE TO LOCALHOST WHEN DEPLOY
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
	}

	startListen(port) {
		this.app.listen(port, () => {
			console.log(`Botmanger Api active at Port ${port}`);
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
				console.warn(
					"⚠️ Backend not available, retrying in 5s...",
					err.message,
				);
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
			console.log("JWT token refreshed.");
			this.startTokenRefreshTimer();
		});
	}

	// Resolves true only when the mapping is actually persisted, so callers can
	// confirm in chat without lying during a backend outage.
	addDevice(botId, deviceId, deviceName) {
		if (!this.token) {
			return Promise.resolve(false);
		}

		return fetch(url + "/bots/addDevice?botId=" + botId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify({ deviceId, deviceName }),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return true;
			})
			.catch((err) => {
				console.log("addDevice failed:", err.message);
				return false;
			});
	}

	removeDevice(botId, deviceId) {
		if (!this.token) {
			return Promise.resolve(false);
		}

		return fetch(
			url +
				"/bots/removeDevice?botId=" +
				botId +
				"&deviceId=" +
				encodeURIComponent(deviceId),
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
			},
		)
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return true;
			})
			.catch((err) => {
				console.log("removeDevice failed:", err.message);
				return false;
			});
	}

	// Wipe cleanup: drop every stored device for this bot in one call.
	clearDevices(botId) {
		if (!this.token) {
			return Promise.resolve(false);
		}

		return fetch(url + "/bots/clearDevices?botId=" + botId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return true;
			})
			.catch((err) => {
				console.log("clearDevices failed:", err.message);
				return false;
			});
	}

	// Per-bot wipe fingerprint (wipeTime/seed/mapSize) — see rustplus/wipeDetect.js.
	// {} means "no baseline yet"; undefined means the backend couldn't be reached
	// (callers must NOT purge on undefined).
	getWipeState(botId) {
		if (!this.token) {
			return Promise.resolve(undefined);
		}

		return fetch(url + "/bots/getWipeState?botId=" + botId, {
			method: "GET",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.json();
			})
			.catch((err) => {
				console.log("getWipeState failed:", err.message);
				return undefined;
			});
	}

	setWipeState(botId, wipeState) {
		if (!this.token) {
			return Promise.resolve(false);
		}

		return fetch(url + "/bots/setWipeState?botId=" + botId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify(wipeState || {}),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return true;
			})
			.catch((err) => {
				console.log("setWipeState failed:", err.message);
				return false;
			});
	}

	addBotFromFCM(ip, port, steam, token, userId) {
		if (!this.token) {
			return;
		}

		this.bot = {
			ip,
			port,
			steam,
			token,
		};

		fetch(url + "/bots/newFromFCM?userId=" + userId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify(this.bot),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err.message);
			});
	}

	getDevices(botId) {
		if (!this.token) {
			// Always a promise — callers chain .then on this before the backend login lands.
			return Promise.resolve(undefined);
		}

		return fetch(url + "/bots/getDevices?botId=" + botId, {
			method: "GET",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.json();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err.message);
			});
	}

	getTrackedPlayers(botId) {
		if (!this.token) {
			return Promise.resolve(undefined);
		}

		return fetch(url + "/bots/getTrackedPlayers?botId=" + botId, {
			method: "GET",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.json();
			})
			.catch((err) => {
				console.log("getTrackedPlayers failed:", err.message);
				return undefined;
			});
	}

	saveTrackedPlayers(botId, trackedPlayers) {
		if (!this.token) {
			return;
		}

		fetch(url + "/bots/setTrackedPlayers?botId=" + botId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify(trackedPlayers || {}),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.text();
			})
			.catch((err) => {
				console.log("saveTrackedPlayers failed:", err.message);
			});
	}

	sendNameUpdate(botId, servername) {
		if (!this.token) {
			return;
		}

		this.NameObj = {
			servername,
		};

		fetch(url + "/bots/updateName?botId=" + botId, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify(this.NameObj),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err);
			});
	}

	pairAccount(discordId, username) {
		if (!this.token) {
			return Promise.reject(new Error("No backend token available"));
		}

		this.discordPair = {
			discordId,
			username,
		};

		return fetch(url + "/discord/pairAccount", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + this.token,
			},
			body: JSON.stringify(this.discordPair),
		})
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				const contentType = res.headers.get("content-type") || "";
				if (contentType.includes("application/json")) {
					return res.json();
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err);
				throw err;
			});
	}

	// !pair <token> — consume a one-time pairing token issued from the dashboard and link
	// this Discord id to its user. Replays/expired tokens reject server-side.
	pairWithToken(token, discordId) {
		if (!this.token) {
			return Promise.reject(new Error("No backend token available"));
		}

		return fetch(
			url +
				"/discord/pair?token=" +
				encodeURIComponent(token) +
				"&discordId=" +
				encodeURIComponent(discordId),
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
			},
		)
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				const contentType = res.headers.get("content-type") || "";
				if (contentType.includes("application/json")) {
					return res.json();
				}
				return res.text();
			})
			.catch((err) => {
				console.log("pairWithToken failed:", err.message);
				throw err;
			});
	}

	getBotIdByServerNameAndDiscordId(serverName, discordId) {
		if (!this.token) {
			return Promise.reject(new Error("No backend token available"));
		}

		return fetch(
			url +
				"/discord/getIdByName?serverName=" +
				encodeURIComponent(serverName) +
				"&discordId=" +
				discordId,
			{
				method: "GET",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
			},
		)
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				const contentType = res.headers.get("content-type") || "";
				if (contentType.includes("application/json")) {
					return res.json();
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err);
				throw err;
			});
	}

	getBotIdbyServerIpAndUserId(bodyJson, userId) {
		if (!this.token) {
			return Promise.reject(new Error("No backend token available"));
		}

		return fetch(
			url +
				"/bots/getIdByServerAndUserId?serverIp=" +
				encodeURIComponent(bodyJson.ip) +
				"&userId=" +
				userId,
			{
				method: "GET",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
			},
		)
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				const contentType = res.headers.get("content-type") || "";
				if (contentType.includes("application/json")) {
					return res.json();
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err);
				throw err;
			});
	}

	bindChannelToBot(botId, channelId) {
		if (!this.token) {
			return Promise.reject(new Error("No backend token available"));
		}

		return fetch(
			url +
				"/bots/addDiscordChannel?botId=" +
				botId +
				"&discordChannelId=" +
				channelId,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer " + this.token,
				},
			},
		)
			.then((res) => {
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.text();
			})
			.then((data) => {
				return data;
			})
			.catch((err) => {
				console.log(err);
				throw err;
			});
	}
}

module.exports = RestHandler;
