const { makeLog } = require("../../util/log.js");

const log = makeLog("community").child("backend");

// A hung backend must never wedge the presence loop or an approval click.
const REQUEST_TIMEOUT_MS = 10000;

/**
 * The one java-backend call this process needs (the health picture behind the
 * status light), and nothing else.
 *
 * Deliberately NOT RestHandler: that class is the bot runtime's own control
 * surface and pulls in express, cors and the whole route tree with it. One call
 * does not justify any of that. It logs in as the SAME service account node-bot
 * uses.
 */
class BackendClient {
	constructor({ url, username, password }) {
		this.url = url;
		this.username = username;
		this.password = password;
		this.token = null;
		this.loginInFlight = null;
	}

	/**
	 * Log in, collapsing concurrent attempts onto one request. Two callers hitting
	 * a 401 at the same moment (the presence poll and an approval) would otherwise
	 * both re-login and one would immediately invalidate the other's work.
	 */
	login() {
		if (this.loginInFlight) return this.loginInFlight;
		this.loginInFlight = (async () => {
			try {
				const res = await fetch(`${this.url}/auth/login`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: this.username, password: this.password }),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const data = await res.json();
				if (!data || !data.token) throw new Error("no token in response");
				this.token = data.token;
				return this.token;
			} finally {
				this.loginInFlight = null;
			}
		})();
		return this.loginInFlight;
	}

	/**
	 * One authenticated call, with a single re-login retry on 401.
	 *
	 * The JWT outlives this process's normal idle time but not a long weekend, and
	 * a bot whose status pill silently froze because its token expired is worse
	 * than no status pill at all.
	 *
	 * @returns the parsed body, or throws
	 */
	async request(path, { asText = false } = {}) {
		if (!this.token) await this.login();

		const send = () =>
			fetch(`${this.url}${path}`, {
				headers: { Authorization: `Bearer ${this.token}` },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});

		let res = await send();
		if (res.status === 401 || res.status === 403) {
			// 403 too: a token minted before an authority change on the service
			// account carries the old authorities until it rolls.
			this.token = null;
			await this.login();
			res = await send();
		}
		if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
		return asText ? (await res.text()).trim() : await res.json();
	}

	/** The health picture behind the status presence. */
	health() {
		return this.request("/system/health");
	}
}

module.exports = { BackendClient, log };
