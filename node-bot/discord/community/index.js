// dotenv FIRST, before anything reads process.env.
require("dotenv").config();

const express = require("express");
const { Client, GatewayIntentBits } = require("discord.js");
const consoleBuffer = require("../../util/consoleBuffer.js");
const {
	requireControlKey,
	matches: matchesControlKey,
	HEADER: CONTROL_HEADER,
} = require("../../util/controlKey.js");
const { makeLog } = require("../../util/log.js");
const { BackendClient } = require("./backendClient.js");
const { StatusPresence } = require("./presence.js");
const { Announcements } = require("./announcements.js");
const { CommitWatcher } = require("./commitWatcher.js");

consoleBuffer.install();
const log = makeLog("community");

// The community-server bot.
//
// A SECOND Discord application, not the product bot, and the split is forced
// rather than chosen: a bot's presence is global across every guild it is in, so
// the product bot cannot show "service live" here without showing the same line
// in every user's own server. This one is in exactly one guild and owns the
// status light in the member list, release announcements, and the Facepunch
// commit watcher. (The beta-access queue lived here too until sign-ups opened
// and the invite gate was deleted, 2026-08-13.)
//
// It runs as its own container from the same image, the way the Discord bridge
// does, so a crash in here cannot take the product bot's gateway session down
// with it.
//
// Intents are deliberately minimal: Guilds only, which is not privileged.
// Nothing here reads message content or member lists; channel history for the
// announcement dedupe is fetched over REST. Nothing to toggle in the dev portal.
const PORT = Number(process.env.COMMUNITY_PORT || 2278);
const TOKEN = process.env.COMMUNITY_DISCORD_TOKEN;
const GUILD_ID = process.env.COMMUNITY_GUILD_ID || "";
const POLL_MS = Number(process.env.COMMUNITY_POLL_SECONDS || 60) * 1000;

const backend = new BackendClient({
	url: process.env.BACKEND_URL,
	username: process.env.BACKEND_USERNAME,
	password: process.env.BACKEND_PASSWORD,
});

// Facepunch commit watcher. Hourly by default and clamped to a 15min floor in the
// watcher itself, so a bad env value cannot turn this into a scraper.
const COMMIT_INTERVAL_MS = Number(process.env.COMMIT_WATCH_INTERVAL_SECONDS || 3600) * 1000;
const COMMIT_PING_USER_ID = process.env.COMMIT_WATCH_PING_USER_ID || "";

let client = null;
let presence = null;
let commits = null;

if (!TOKEN) {
	// Not an error, and the same rule the Discord bridge follows: the dev stack
	// runs this service with no token on purpose, so it can never open a second
	// gateway session on production's token or edit production's announcements.
	log.info("COMMUNITY_DISCORD_TOKEN unset — gateway disabled, HTTP surface only");
} else {
	client = new Client({ intents: [GatewayIntentBits.Guilds] });

	// The one guild this bot serves: COMMUNITY_GUILD_ID when set, else the
	// single guild it is in — and a refusal to guess between several. (The same
	// rule the beta queue applied before it was deleted.)
	const resolveGuild = async () => {
		if (GUILD_ID) return client.guilds.fetch(GUILD_ID);
		const guilds = await client.guilds.fetch();
		if (guilds.size !== 1) {
			throw new Error(`in ${guilds.size} guilds and COMMUNITY_GUILD_ID unset - refusing to guess`);
		}
		return guilds.first().fetch();
	};

	client.once("ready", async () => {
		log.info(`connected as ${client.user.tag}`);

		presence = new StatusPresence(client, backend, { intervalMs: POLL_MS });
		presence.start();

		let guild = null;
		try {
			guild = await resolveGuild();
		} catch (err) {
			// The status light is the more visible job and must survive a broken
			// guild lookup: it needs no guild at all.
			log.error(`guild resolution failed: ${err.message}`);
		}

		if (guild) {
			// Guarded separately: a release notice must never be able to take
			// down the status light.
			try {
				await new Announcements(client, guild).run();
			} catch (err) {
				log.error(`announcements failed: ${err.message}`);
			}

			// Guarded on its own for the same reason: a missing #rust-commits
			// channel, or a Facepunch outage, must not cost the status light.
			try {
				commits = new CommitWatcher(client, guild, {
					intervalMs: COMMIT_INTERVAL_MS,
					pingUserId: COMMIT_PING_USER_ID,
				});
				await commits.start();
			} catch (err) {
				log.error(`commit watcher failed to start: ${err.message}`);
			}
		}
	});

	client.on("error", (err) => log.warn(`gateway error: ${err.message}`));

	client.login(TOKEN).catch((err) => {
		log.error(`could not log in: ${err.message}`);
		process.exit(1);
	});
}

// Throws when unset, which is the intent: the /console read below must never
// quietly be open to whatever can reach the port.
const controlKey = requireControlKey();

const app = express();

// Liveness stays open, matching the /healthz contract the other services use.
app.get("/healthz", (req, res) => {
	res.json({
		ok: true,
		uptimeSec: Math.round(process.uptime()),
		gateway: !!TOKEN,
		ready: !!(client && client.isReady && client.isReady()),
	});
});

// Everything past /healthz needs the control key. The comment that used to sit
// above said "no auth gate because there is nothing behind it: this process has
// no control surface" — true of control, and /console is a READ surface. Both
// sibling processes gate the identical endpoint, and util/controlKey.js states
// the project's own threat model: the ports are not published, but inside the
// compose network is not a security boundary.
app.use((req, res, next) => {
	if (matchesControlKey(req.get(CONTROL_HEADER), controlKey)) return next();
	log.warn(`rejected unauthenticated ${req.method} ${req.originalUrl} from ${req.ip}`);
	res.status(401).json({ error: "control key required" });
});

app.get("/console", (req, res) => {
	try {
		res.json(consoleBuffer.snapshot(req.query.lines));
	} catch {
		res.status(500).json({ error: "console snapshot failed" });
	}
});

const server = app.listen(PORT, () => log.info(`community bot listening on ${PORT}`));

// An unhandled throw here must not leave a half-live gateway holding a session:
// exit and let docker restart it, the same call node-bot makes.
process.on("uncaughtException", (err) => {
	log.error(`FATAL uncaught exception: ${err.stack || err.message}`);
	process.exit(1);
});
process.on("unhandledRejection", (reason) => {
	log.error(`FATAL unhandled rejection: ${reason}`);
	process.exit(1);
});

const shutdown = (sig) => {
	log.info(`${sig} received, shutting down`);
	server.close();
	if (presence) presence.stop();
	if (commits) commits.stop();
	if (client) {
		try {
			client.destroy();
		} catch {
			/* already gone */
		}
	}
	setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
