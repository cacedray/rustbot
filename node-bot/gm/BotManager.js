const RustPlusBot = require("../rustplus/RustPlusBot.js");
const MarkerFeed = require("./MarkerFeed.js");

class BotManager {
	runningServers = {};
	fcmConnections = {};
	discordConnections = {};
	// serverKey (ip:port) -> shared MarkerFeed. One marker poll per GAME
	// SERVER regardless of how many bots run on it.
	markerFeeds = {};

	constructor() {}

	getMarkerFeed(serverKey) {
		if (!this.markerFeeds[serverKey]) {
			this.markerFeeds[serverKey] = new MarkerFeed(serverKey);
		}
		return this.markerFeeds[serverKey];
	}

	releaseMarkerFeed(bot) {
		const key = `${bot.server}:${bot.port}`;
		const feed = this.markerFeeds[key];
		if (!feed) return;
		feed.unsubscribe(bot);
		if (feed.size === 0) delete this.markerFeeds[key];
	}

	setWss(wss) {
		this.wss = wss;
	}

	setDiscord(discord) {
		this.discord = discord;
	}

	setRest(rest) {
		this.rest = rest;
	}

	setFCMListener(fcm) {
		this.fcm = fcm;
	}

	addDevice(botId, deviceId, deviceName) {
		this.rest.addDevice(botId, deviceName, deviceId);
	}

	// Persisted !track list — proxied to the backend like devices.
	getTrackedPlayers(botId) {
		return this.rest.getTrackedPlayers(botId);
	}

	saveTrackedPlayers(botId, trackedPlayers) {
		this.rest.saveTrackedPlayers(botId, trackedPlayers);
	}

	// Full deviceId -> deviceName map for this bot (used by !upkeep to scan monitors).
	getDevices(botId) {
		return this.rest.getDevices(botId);
	}

	getDeviceId(botId, devicename) {
		return this.rest.getDevices(botId).then((devices) => {
			const entry = Object.entries(devices).find(
				([id, name]) => name === devicename,
			);

			if (!entry) {
				throw new Error(`Device "${devicename}" not found`);
			}

			const [deviceId] = entry;
			return deviceId;
		});
	}

	getCurrentStatus() {
		return this.getStatus();
	}

	sendStatusUpdate() {
		this.wss.sendStatusUpdate(this.getStatus());
	}

	// The backend re-pushes /bots/start for every cached running bot each time its
	// websocket to us reconnects. Starting must therefore be idempotent: stacking a
	// second RustPlusBot for the same botId leaves the old one's timers running
	// forever — every event/announcement sent N times (the server dedupes the copies,
	// which reads as "messages get refused"), Discord mirrored N times, and
	// BattleMetrics polled N times over (which got this host IP-banned).
	startServer(botId, serverIp, serverPort, steam, token, discordChannelId) {
		const existing = this.runningServers[botId];
		if (existing) {
			console.log(`Bot ${botId} already running — keeping existing instance`);
			if (discordChannelId) existing.setDiscordChannel(discordChannelId);
			this.sendStatusUpdate();
			return;
		}
		this.runningServers[botId] = new RustPlusBot(
			botId,
			serverIp,
			serverPort,
			steam,
			token,
			this,
			discordChannelId,
		);
		this.sendStatusUpdate();
	}

	initServer(botId, serverIp, serverPort, steam, token) {
		const existing = this.runningServers[botId];
		if (existing) {
			console.log(`Bot ${botId} already running — keeping existing instance`);
			return existing.serverName;
		}
		this.runningServers[botId] = new RustPlusBot(
			botId,
			serverIp,
			serverPort,
			steam,
			token,
			this,
			"",
		);
		this.sendStatusUpdate();
		return this.runningServers[botId].getServerName();
	}

	stopServer(botId) {
		if (this.runningServers[botId]) {
			this.runningServers[botId].stop();
			this.runningServers[botId] = null;
			this.sendStatusUpdate();
		} else {
			console.log("Tried stopping unknowen bot: " + botId);
		}
	}

	getServerName(botId) {
		return this.runningServers[botId].serverName;
	}

	getStatus() {
		const botIds = Object.keys(this.runningServers).filter(
			(id) => this.runningServers[id] !== null,
		);
		return botIds;
	}

	// Runtime snapshot for the admin panel (backend proxies GET /stats here).
	// Everything read-only and cheap: no Rust+ or gateway calls are made.
	getRuntimeStats() {
		const bots = Object.entries(this.runningServers)
			.filter(([, bot]) => bot)
			.map(([botId, bot]) => {
				const tracker = bot.playerTracker;
				return {
					botId,
					server: `${bot.server}:${bot.port}`,
					serverName: bot.serverName,
					wsConnected: !!(
						bot.rustplus &&
						bot.rustplus.websocket &&
						bot.rustplus.isConnected()
					),
					discordBound: !!bot.discordChannel,
					trackedCount: tracker ? tracker.tracked.size : 0,
					bmServerId: tracker ? tracker.bmServerId : null,
					bmBlocked: tracker ? tracker.bmBlocked() : false,
					bmBlockKind: tracker ? tracker.bmBlockKind : null,
				};
			});
		return {
			now: Date.now(),
			bots,
			feeds: Object.entries(this.markerFeeds).map(([serverKey, feed]) => ({
				serverKey,
				subscribers: feed.size,
				delegateBotId: feed.delegateId,
				initialized: feed.initialized,
			})),
			fcmConnections: Object.keys(this.fcmConnections).length,
			discord: {
				enabled: !!this.discord,
				ready: !!(
					this.discord &&
					this.discord.client &&
					typeof this.discord.client.isReady === "function" &&
					this.discord.client.isReady()
				),
			},
		};
	}

	sendNameUpdate(botId, newName) {
		this.rest.sendNameUpdate(botId, newName);
	}

	async fcmListen(androidId, securityToken, userId) {
		if (this.fcmConnections[userId]) {
			this.fcmConnections[userId].destroy();
			delete this.fcmConnections[userId];
			return false;
		}

		const client = await this.fcm.startListener(
			androidId,
			securityToken,
			userId,
		);
		this.fcmConnections[userId] = client;
		return true;
	}

	addBotFromFCM(serverIp, serverPort, steam, token, userId) {
		this.rest.addBotFromFCM(serverIp, serverPort, steam, token, userId);
	}

	getFCMState(userId) {
		if (this.fcmConnections[userId]) {
			return true;
		}
		return false;
	}

	setDiscordConnection(userId, guildId, channelId) {
		this.discordConnections[userId] = { guildId, channelId };
	}

	getDiscordConnection(userId) {
		return this.discordConnections[userId] || null;
	}

	removeDiscordConnection(userId) {
		delete this.discordConnections[userId];
	}

	// Returns true on success, false if the target bot isn't currently running.
	bindChannelToBot(botId, channelId) {
		const bot = this.runningServers[botId];
		if (!bot) return false;
		// One bot per channel: detach whatever bot is currently mirroring here
		// before binding the new one, so getBotByChannel never returns a stale bot.
		const current = this.getBotByChannel(channelId);
		if (current && current.botId !== botId) {
			current.setDiscordChannel("");
		}
		this.rest.bindChannelToBot(botId, channelId);
		bot.setDiscordChannel(channelId);
		return true;
	}

	// Push the live status embed to a bound channel's pinned panel (live status feature).
	updateStatusPanel(channelId, embed) {
		if (this.discord) this.discord.updateStatusPanel(channelId, embed);
	}

	sendMessageToBoundChannels(channelId, message) {
		// No-op when Discord is disabled (no DISCORD_TOKEN, e.g. the test stack).
		if (this.discord) this.discord.sendMessageToBoundChannel(channelId, message);
	}

	getBotByChannel(channelId) {
		return (
			Object.values(this.runningServers).find(
				(bot) => bot && bot.discordChannel === channelId,
			) || null
		);
	}

	// Relay a plain (non-command) Discord message into the team chat of the bot
	// bound to that channel. No-op if the channel isn't bound to a running bot.
	relayDiscordChat(channelId, discordUser, text) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return;
		bot.relayChatToGame(discordUser, text);
	}

	// Run a !command typed in a bound Discord channel against that channel's bot.
	// Responses go to in-game team chat and mirror back to Discord.
	handleDiscordCommand(channelId, commandMessage, sender) {
		const bot = this.getBotByChannel(channelId);
		if (!bot) return; // channel isn't bound to a running bot
		bot.RustCommandHandler.dispatch(commandMessage, sender);
	}

	sendAlarm(message, bodyJson, userId) {
		this.rest.getBotIdbyServerIpAndUserId(bodyJson, userId).then((botId) => {
			const backendResponse =
				typeof botId === "string" ? botId : JSON.stringify(botId);
			this.runningServers[botId].sendTeamMessage("Raid Alert: " + message);
		});
	}

	sendSwitchInfo(bodyJson, userId) {
		this.rest.getBotIdbyServerIpAndUserId(bodyJson, userId).then((botId) => {
			const backendResponse =
				typeof botId === "string" ? botId : JSON.stringify(botId);
			this.runningServers[botId].sendTeamMessage(
				`Smart Switch Pairing with id: ${bodyJson.entityId}`,
			);
		});
	}
}

module.exports = BotManager;
