// Tiny scoped logger: "<ISO time> [scope] message ...". One process hosts many
// bots, so every line needs WHEN and WHO — the send↔echo forensics of 2026-07
// were done by hand-matching bare console.log lines, never again. console.*
// underneath, so docker log collection keeps working unchanged.
//
// Levels exist so the noisy-but-sometimes-vital lines (every marker tick, every
// teardown) can be written at debug and stay out of the way until someone is
// actually chasing something. LOG_LEVEL=debug turns them on; default is info.

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

function threshold() {
	const want = String(process.env.LOG_LEVEL || "info").toLowerCase();
	return LEVELS[want] === undefined ? LEVELS.info : LEVELS[want];
}

// Read once at require time — a level that can change mid-process makes two lines
// about the same event disagree about whether they exist.
const ACTIVE = threshold();

function makeLog(scope) {
	const prefix = () => `${new Date().toISOString()} [${scope}]`;
	const at = (level, sink) =>
		LEVELS[level] <= ACTIVE
			? (...args) => sink(prefix(), ...args)
			: () => {};
	return {
		error: at("error", console.error),
		warn: at("warn", console.warn),
		info: at("info", console.log),
		debug: at("debug", console.log),
		// Sub-scope, e.g. makeLog("bot").child(botId) -> "[bot:abc123]"
		child: (sub) => makeLog(`${scope}:${sub}`),
	};
}

module.exports = { makeLog, LEVELS };
