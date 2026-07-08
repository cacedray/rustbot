// Tiny scoped logger: "<ISO time> [scope] message ...". One process hosts many
// bots, so every line needs WHEN and WHO — the send↔echo forensics of 2026-07
// were done by hand-matching bare console.log lines, never again. console.*
// underneath, so docker log collection keeps working unchanged.
function makeLog(scope) {
	const prefix = () => `${new Date().toISOString()} [${scope}]`;
	return {
		info: (...args) => console.log(prefix(), ...args),
		warn: (...args) => console.warn(prefix(), ...args),
		error: (...args) => console.error(prefix(), ...args),
		// Sub-scope, e.g. makeLog("bot").child(botId) -> "[bot:abc123]"
		child: (sub) => makeLog(`${scope}:${sub}`),
	};
}

module.exports = { makeLog };
