// Everything the bot SAYS: the one socket write, the duplicate gate, the
// mute detector, the Discord mirror and the echo bookkeeping that tells the
// bot's own lines apart from the owner typing.
//
// Mixed into RustPlusBot.prototype. It is one file because the pieces only make
// sense together: Rust+ gives the bot the OWNER's Steam identity, so the only
// way to recognise its own output coming back off the server is to remember
// exactly what it just sent (relaySends / botSends) and match the echo. Get
// that wrong and the bot either mirrors itself into Discord forever or executes
// attacker-chosen text as a command.

const { sanitizeForChat } = require("./chatSanitizer.js");
const { splitForChat } = require("./chatSplit.js");
const { shouldSend } = require("./outboundGate.js");
const { stepChatSend } = require("./chatMute.js");

const DUPLICATE_SEND_WINDOW_MS = 5000;

module.exports = {
	// The one place bytes leave for team chat. Drops (with a log line) instead of
	// throwing when the socket is down, suppresses an identical line inside the
	// duplicate window (the server silently drops those — they look "refused"),
	// and always captures the server's verdict so a real refusal is visible in
	// the logs. Returns true only if the message was actually handed to the socket.

	_sendRaw(text, callback, opts) {
		if (!this.rustplus || !this.rustplus.websocket || !this.rustplus.isConnected()) {
			this.log.warn("chat send skipped (disconnected):", JSON.stringify(text));
			return false;
		}
		if (!shouldSend(this.outboundSent, text, Date.now(), DUPLICATE_SEND_WINDOW_MS)) {
			this.log.info("chat send skipped (duplicate within 5s):", JSON.stringify(text));
			return false;
		}
		// Every response feeds the mute detector, whoever supplied the callback —
		// the tracker's replies must count the same as announcements, or a muted
		// server would only be half-noticed.
		const mirrorOnReject = !!(opts && opts.mirrorOnReject);
		const cb = (resp) => {
			const err = resp && resp.response && resp.response.error;
			this.guard("chat send verdict", () =>
				this.noteChatSendResult(!err, text, mirrorOnReject),
			);
			if (err && !callback) {
				this.log.warn(
					"chat send rejected:",
					JSON.stringify(err),
					"text:",
					JSON.stringify(text),
				);
			}
			if (callback) callback(resp);
		};
		try {
			this.rustplus.sendTeamMessage(text, cb);
			return true;
		} catch (err) {
			this.log.error("chat send failed:", err.message, "text:", JSON.stringify(text));
			return false;
		}
	},

	// The in-game name the bot sends under (the paired account) — that's whose
	// offline-ness gets bot chat blocked on servers that do that. Read from the
	// last team poll; null until one landed.
	identityName() {
		const members =
			(this.teamInfo && this.teamInfo.members) || [];
		const me = members.find(
			(m) => m && m.steamId && String(m.steamId) === String(this.playerId),
		);
		return me ? me.name : null;
	},

	// A send verdict came back. Rejections beyond the first flip the bot into
	// "muted by server": one explanatory notice to the bound Discord channel +
	// an admin-log system row, then every refused ANNOUNCEMENT mirrors to
	// Discord (its normal mirror rides the in-game echo, which a rejected send
	// never produces — without this the mute made Discord go dark too). Any
	// accepted send ends the mute; the attempts themselves are the probe.
	noteChatSendResult(ok, text, mirrorOnReject) {
		const { next, event } = stepChatSend(this.chatMute, ok, Date.now());
		this.chatMute = next;

		if (!ok && next.active && mirrorOnReject && this.discordChannel) {
			// Plain, like its echo-mirror would have been — the notice below is
			// what tells the channel why lines are arriving this way.
			this.botManager.sendMessageToBoundChannels(this.discordChannel, text);
		}

		if (event === "muted") {
			const who = this.identityName();
			const why = who
				? `this server appears to block team chat while ${who} (the account the bot is paired through) is offline`
				: "some servers block team chat while the paired account is offline";
			this.log.warn(
				`server is REFUSING bot chat (message_not_sent x${next.rejects}) - ${why}`,
			);
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: `game server started refusing bot chat (message_not_sent) - ${why}`,
			});
			if (this.discordChannel) {
				this.botManager.sendMessageToBoundChannels(
					this.discordChannel,
					`⚠️ ${this.serverName !== "undefined" ? this.serverName : "The server"} is refusing the bot's team-chat messages - ${why}. ` +
						"Bot announcements will be mirrored here until in-game chat works again.",
				);
			}
		}
		if (event === "unmuted") {
			this.log.info("server accepts bot chat again - mute lifted");
			this.botManager.logChat(this.botId, {
				kind: "system",
				sender: null,
				steamId: null,
				message: "game server accepts bot chat again",
			});
			if (this.discordChannel) {
				this.botManager.sendMessageToBoundChannels(
					this.discordChannel,
					"✅ In-game chat is accepted again - announcements are back in team chat.",
				);
			}
		}
	},

	sendTeamMessage(message, callback) {
		// The server truncates past 128 chars (silently — response still "ok"), so long
		// lines go out as word-boundary chunks. Each chunk echoes separately, so each
		// is remembered (only if it really went out) for the "BOT" labelling — the bot
		// shares the owner's Steam identity, echoes can't be told apart by steamId.
		let sent = false;
		for (const text of splitForChat(sanitizeForChat(message))) {
			// mirrorOnReject: announcements/replies a muted server refuses still
			// reach the bound Discord channel. replyDual/relay paths opt out —
			// they already put their own copy on Discord.
			if (this._sendRaw(text, callback, { mirrorOnReject: true })) {
				this.botSends.remember(text);
				sent = true;
			}
		}
		// Bot lines land in the admin chat log at SEND time (their echoes are
		// consumed for mirror labelling and never logged) — one row per message,
		// pre-sanitize text, none for duplicate-window/disconnected drops.
		if (sent) {
			this.botManager.logChat(this.botId, {
				kind: "bot",
				sender: null,
				steamId: null,
				message,
			});
		}
	},

	// Reply to a command/tracker action on both surfaces with surface-appropriate text.
	// In-game gets `gameText` ASCII-sanitized (Rust drops non-ASCII chat) and its echo's
	// Discord mirror is suppressed, so we can post `discordText` to the bound channel
	// verbatim — Discord renders Unicode (real player names) fine and can carry a longer,
	// richer variant. Pass discordText=null to skip Discord; gameText=null to skip in-game.
	replyDual(gameText, discordText, callback) {
		let gameSent = false;
		if (gameText != null) {
			// Suppress these lines' mirror — Discord receives discordText below, unfiltered.
			for (const text of splitForChat(sanitizeForChat(gameText))) {
				if (this._sendRaw(text, callback)) {
					this.relaySends.remember(text);
					gameSent = true;
				}
			}
		}
		const discordPosts = discordText != null && this.discordChannel;
		if (discordPosts) {
			// No "BOT:" label — on Discord the line already appears under the bot's
			// own author name; only player lines need a "<name>:" prefix.
			this.botManager.sendMessageToBoundChannels(
				this.discordChannel,
				discordText,
			);
		}
		// ONE admin-log row per dual reply. The game half's echo classifies as a
		// relay and is never logged, so this is the only place a dual reply is
		// recorded. Log the variant that was actually delivered: the richer
		// Unicode discordText when Discord got it, else the in-game gameText.
		if (gameSent || discordPosts) {
			this.botManager.logChat(this.botId, {
				kind: "bot",
				sender: null,
				steamId: null,
				message: discordPosts ? discordText : gameText,
			});
		}
	},

	// Relay a plain Discord message into the in-game team chat as "<user>: <text>".
	// Remembered (as a relay, not a bot line) so the mirror-back drops it instead of
	// echoing Discord → Discord, and it doesn't read as "BOT".
	relayChatToGame(discordUser, text) {
		for (const line of splitForChat(sanitizeForChat(`${discordUser}: ${text}`))) {
			if (this._sendRaw(line)) this.relaySends.remember(line);
		}
	},

	// True (and forgets it) if `content` is a line we just relayed from Discord, so
	// the team-chat→Discord mirror can drop it instead of echoing Discord to Discord.
	consumeRelayedEcho(content) {
		return this.relaySends.consume(content);
	},

	// True (and forgets it) if `content` is a line the bot itself sent (a command reply
	// or event alert), so the mirror labels it "BOT". A line the owner typed won't match.
	consumeBotEcho(content) {
		return this.botSends.consume(content);
	},
};
