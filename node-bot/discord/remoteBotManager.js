const { makeLog } = require("../util/log.js");
const { HEADER } = require("../util/controlKey.js");

const log = makeLog("discord").child("remote");
const TIMEOUT_MS = 10000;

// Presents the slice of BotManager that DiscordBot and DiscordBotCommands use,
// backed by HTTP to the connector instead of by in-process state.
//
// The point of the shim is that neither of those files changes. They are the
// oldest, least-tested code in this repo (the whole
// neighbourhood is fragile), and rewriting their call sites at the same time as moving
// them into a new process would make any breakage impossible to attribute. So
// the method names, arguments and return shapes are exactly what BotManager
// answered:
//
//   getBotByChannel  -> {botId, serverName, callerRole?} | null
//   bindChannelToBot -> boolean, false = "not running right now"
//   handleDiscordCommand / relayDiscordChat -> fire and forget
//   rest.pairWithToken / rest.getBotIdByServerNameAndDiscordId -> promises
//
// One deliberate difference: getBotByChannel is SYNCHRONOUS in BotManager and
// cannot be here. See the comment on it.
class RemoteBotManager {
	constructor(nodeUrl, controlKey) {
		this.nodeUrl = (nodeUrl || "").replace(/\/$/, "");
		this.controlKey = controlKey;
		this.discord = null;
		// DiscordBotCommands reaches through .rest for the two calls that need the
		// java-backend; the connector proxies both, so the bridge holds one
		// credential and no backend session of its own.
		this.rest = {
			pairWithToken: (token, discordId) =>
				this.call("POST", "/discord/pair", { token, discordId }).then((r) => {
					if (!r || r.ok !== true) throw new Error("pair rejected");
					return r.data;
				}),
			getBotIdByServerNameAndDiscordId: (serverName, discordId) =>
				this.call(
					"GET",
					`/discord/botIdByName?serverName=${encodeURIComponent(serverName)}` +
						`&discordId=${encodeURIComponent(discordId)}`,
				).then((r) => (r ? r.botId : null)),
		};
	}

	setDiscord(discord) {
		this.discord = discord;
	}

	async call(method, path, body) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
		try {
			const res = await fetch(`${this.nodeUrl}${path}`, {
				method,
				headers: { "Content-Type": "application/json", [HEADER]: this.controlKey },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: ctrl.signal,
			});
			if (!res.ok) {
				log.warn(`${method} ${path} -> HTTP ${res.status}`);
				return null;
			}
			return await res.json();
		} catch (err) {
			log.warn(`${method} ${path} failed: ${err && err.message}`);
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * ASYNC, where BotManager's was synchronous — the one shape change the split
	 * forces, because the answer now lives in another process.
	 *
	 * Both callers already sit in async-friendly places (an interactionCreate
	 * handler and !bind's guard), so they are awaited at the call site rather
	 * than papered over with a cache. A cache would be the wrong fix twice: it
	 * would go stale exactly when a bot stops, and "which bot owns this channel"
	 * is the question the whole binding bug was about.
	 */
	getBotByChannel(channelId, discordId) {
		// With a Discord user id the connector adds `callerRole` (what that
		// account is to the bound bot); !switch uses it to let the incumbent's
		// owner or officer move the channel without Manage Channels.
		let path = `/discord/botByChannel?channelId=${encodeURIComponent(channelId)}`;
		if (discordId) path += `&discordId=${encodeURIComponent(discordId)}`;
		return this.call("GET", path);
	}

	bindChannelToBot(botId, channelId) {
		return this.call("POST", "/discord/bind", { botId, channelId }).then((r) => !!(r && r.ok));
	}

	handleDiscordCommand(channelId, command, sender, discordId) {
		return this.call("POST", "/discord/command", { channelId, command, sender, discordId });
	}

	relayDiscordChat(channelId, discordUser, text) {
		return this.call("POST", "/discord/chat", { channelId, sender: discordUser, text });
	}
}

module.exports = RemoteBotManager;
