const fs = require("fs");
const path = require("path");
const { makeLog } = require("../util/log.js");

const log = makeLog("feedstore");

// One small JSON file ({ serverKey: eventState }) so MarkerFeed event history
// survives a node restart or redeploy: !heli/!cargo/!small/!large keep their
// answers, an in-flight heli isn't re-announced, and armed loot timers still
// fire. Under docker the file sits on the feed_state volume (FEED_STATE_FILE);
// deleting the file is the old "start clean" behavior when a bug hunt wants it.
//
// This is deliberately NOT backend state: it's server-global (keyed by game
// server, not by bot/user), it's cache-grade (losing it costs a few "hasnt
// been seen yet" answers, nothing more), and a plain file keeps the restore
// path synchronous — feeds are built on demand in the middle of a bot start.
class FeedStateStore {
	// Writes coalesce: events arrive in bursts (heli down + loot timer armed in
	// one tick) and none of them are worth an fsync each.
	static WRITE_DEBOUNCE_MS = 2000;

	constructor(file) {
		this.file = file;
		this.states = {};
		this.writeTimer = null;
		try {
			this.states = JSON.parse(fs.readFileSync(file, "utf8")) || {};
			log.info(
				`restored feed event state for ${Object.keys(this.states).length} server(s) from ${file}`,
			);
		} catch (err) {
			if (err.code !== "ENOENT") {
				log.warn(`feed state unreadable, starting empty: ${err.message}`);
			}
		}
	}

	get(serverKey) {
		return this.states[serverKey] || null;
	}

	put(serverKey, state) {
		this.states[serverKey] = state;
		if (this.writeTimer) return;
		this.writeTimer = setTimeout(() => {
			this.writeTimer = null;
			this.flush();
		}, FeedStateStore.WRITE_DEBOUNCE_MS);
		// A pending write must never keep the process alive on shutdown —
		// BotManager.shutdown() flushes explicitly.
		if (this.writeTimer.unref) this.writeTimer.unref();
	}

	flush() {
		if (this.writeTimer) {
			clearTimeout(this.writeTimer);
			this.writeTimer = null;
		}
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			// Write-then-rename so a crash mid-write can't leave half a JSON
			// file — a torn file would silently reset every server's history.
			const tmp = this.file + ".tmp";
			fs.writeFileSync(tmp, JSON.stringify(this.states));
			fs.renameSync(tmp, this.file);
		} catch (err) {
			log.warn(`feed state write failed: ${err.message}`);
		}
	}
}

module.exports = FeedStateStore;
