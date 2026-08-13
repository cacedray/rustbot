// Per-GAME-SERVER rollup of the per-bot rows in getRuntimeStats (the admin
// panel's Servers view). Pure so the aggregation rules are testable; WHY the
// connection count is the number that matters is explained at the call site
// in BotManager (the measured 5-sockets-per-source-IP ceiling).
//
// serverName: any bot on the server that has learned the name may supply it.
// A bot's name is null until its first getInfo answers, so "first enumerated
// bot wins" left whole rows unnamed whenever that bot was still waiting.
function rollupServers(bots, maxConnectionsPerIp) {
	return Object.values(
		bots.reduce((acc, b) => {
			const s = (acc[b.server] ??= {
				serverKey: b.server,
				serverName: null,
				connections: 0,
				connected: 0,
				maxConnectionsPerIp,
				tokensPerMin: 0,
				callsPerMin: 0,
			});
			if (!s.serverName && b.serverName) s.serverName = b.serverName;
			s.connections += 1;
			if (b.wsConnected) s.connected += 1;
			if (b.rustplus) {
				s.tokensPerMin += b.rustplus.lastMinTokens || 0;
				s.callsPerMin += b.rustplus.lastMinCalls || 0;
			}
			return acc;
		}, {}),
	).map((s) => ({ ...s, atCeiling: s.connections >= s.maxConnectionsPerIp }));
}

module.exports = { rollupServers };
