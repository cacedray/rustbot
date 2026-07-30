const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const { makeLog } = require("../util/log.js");

const log = makeLog("rustmapsdisk");

// On-disk store for RustMaps overlays, so a map costs ONE content-CDN download
// ever — not one per process.
//
// WHY DISK. Both the overlay PNG and the rustmaps id that identifies it are
// pinned to the MAP, which only changes on wipe. Holding them in memory alone
// meant every redeploy threw them away and each watched server re-paid a
// BattleMetrics lookup plus a ~730KB download, all at once — a thundering herd
// on every deploy, for data that had not changed in days.
//
// TTL IS THE WIPE, and it needs no clock: entries are keyed by the rustmaps
// mapid, and a wipe mints a new mapid. So a cached file can never be stale for
// the map it belongs to — it simply stops being asked for. `maxAgeMs` is only
// disk hygiene (evicting maps nobody plays any more), never correctness.
//
// Same conventions as feedStateStore: the docker volume, write-then-rename, and
// every failure is non-fatal — this is a cache, so a broken disk must degrade to
// "fetch it again", never to a broken dashboard.
class RustMapsDiskCache {
	// A wiped map is dead to us; this only stops old files accumulating forever.
	static DEFAULT_MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000; // ~45 days
	static DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

	constructor(opts = {}) {
		this.dir = opts.dir;
		this.maxAgeMs = opts.maxAgeMs || RustMapsDiskCache.DEFAULT_MAX_AGE_MS;
		this.maxBytes = opts.maxBytes || RustMapsDiskCache.DEFAULT_MAX_BYTES;
		this.refsFile = path.join(this.dir, "refs.json");
		this.refs = {}; // wipeVersion -> { mapid, saveVersion }
		this.writeTimer = null;
		this.enabled = true;
		try {
			fs.mkdirSync(this.dir, { recursive: true });
		} catch (err) {
			// No volume / read-only fs: run as a pure in-memory cache rather than
			// throwing on every overlay request.
			this.enabled = false;
			log.warn(`overlay disk cache disabled (${err.message}) - CDN per process`);
			return;
		}
		try {
			this.refs = JSON.parse(fs.readFileSync(this.refsFile, "utf8")) || {};
			const n = Object.keys(this.refs).length;
			if (n) log.info(`restored ${n} rustmaps ref(s) - no BattleMetrics call needed for them`);
		} catch (err) {
			if (err.code !== "ENOENT") {
				log.warn(`rustmaps refs unreadable, starting empty: ${err.message}`);
			}
		}
	}

	// mapid + layer are both [a-z0-9]-ish already (the layer is allowlisted and
	// the mapid is a hex content hash), but never build a path from them without
	// stripping separators — this is the one place a remote value touches fs.
	fileFor(mapid, layer) {
		const safe = `${String(mapid)}-${String(layer)}`.replace(/[^a-zA-Z0-9._-]/g, "");
		return path.join(this.dir, `${safe}.png`);
	}

	async get(mapid, layer) {
		if (!this.enabled) return null;
		try {
			const buf = await fsp.readFile(this.fileFor(mapid, layer));
			return buf && buf.length ? buf : null;
		} catch (err) {
			if (err.code !== "ENOENT") log.warn(`overlay read failed: ${err.message}`);
			return null;
		}
	}

	async set(mapid, layer, buf) {
		if (!this.enabled || !buf || !buf.length) return;
		const file = this.fileFor(mapid, layer);
		const tmp = `${file}.tmp`;
		try {
			await fsp.writeFile(tmp, buf);
			await fsp.rename(tmp, file); // atomic: a torn PNG would decode to junk
		} catch (err) {
			log.warn(`overlay write failed: ${err.message}`);
			try {
				await fsp.unlink(tmp);
			} catch {
				/* best effort */
			}
		}
	}

	getRef(wipeVersion) {
		return (this.enabled && this.refs[wipeVersion]) || null;
	}

	putRef(wipeVersion, ref) {
		if (!this.enabled || !wipeVersion || !ref) return;
		const existing = this.refs[wipeVersion];
		if (existing && existing.mapid === ref.mapid) return;
		this.refs[wipeVersion] = ref;
		if (this.writeTimer) return;
		this.writeTimer = setTimeout(() => {
			this.writeTimer = null;
			this.flushRefs();
		}, 2000);
		if (this.writeTimer.unref) this.writeTimer.unref();
	}

	flushRefs() {
		if (!this.enabled) return;
		if (this.writeTimer) {
			clearTimeout(this.writeTimer);
			this.writeTimer = null;
		}
		try {
			const tmp = `${this.refsFile}.tmp`;
			fs.writeFileSync(tmp, JSON.stringify(this.refs));
			fs.renameSync(tmp, this.refsFile);
		} catch (err) {
			log.warn(`rustmaps refs write failed: ${err.message}`);
		}
	}

	// Disk hygiene, run once at boot. Drops overlays for maps that have been
	// wiped away (nothing asks for them again) and any ref whose files are gone,
	// oldest first if the directory has grown past the budget.
	async prune(now = Date.now()) {
		if (!this.enabled) return { removed: 0, bytes: 0 };
		let removed = 0;
		try {
			const names = (await fsp.readdir(this.dir)).filter((n) => n.endsWith(".png"));
			const stats = [];
			for (const name of names) {
				const file = path.join(this.dir, name);
				try {
					const st = await fsp.stat(file);
					stats.push({ file, mtime: st.mtimeMs, size: st.size });
				} catch {
					/* vanished under us */
				}
			}
			const drop = async (entry) => {
				try {
					await fsp.unlink(entry.file);
					removed++;
				} catch {
					/* best effort */
				}
			};
			const survivors = [];
			for (const entry of stats) {
				if (now - entry.mtime > this.maxAgeMs) await drop(entry);
				else survivors.push(entry);
			}
			survivors.sort((a, b) => a.mtime - b.mtime); // oldest first
			let total = survivors.reduce((n, e) => n + e.size, 0);
			while (total > this.maxBytes && survivors.length) {
				const oldest = survivors.shift();
				total -= oldest.size;
				await drop(oldest);
			}
			if (removed) log.info(`pruned ${removed} stale overlay file(s)`);
			return { removed, bytes: total };
		} catch (err) {
			log.warn(`overlay prune failed: ${err.message}`);
			return { removed, bytes: 0 };
		}
	}
}

// Default location: alongside the feed state on the same docker volume, so one
// mount covers both and dev runs work with no env at all.
function defaultDir() {
	const feedFile = process.env.FEED_STATE_FILE;
	const base = feedFile
		? path.dirname(feedFile)
		: path.join(__dirname, "..", "data");
	return process.env.RUSTMAPS_CACHE_DIR || path.join(base, "rustmaps");
}

module.exports = { RustMapsDiskCache, defaultDir };
