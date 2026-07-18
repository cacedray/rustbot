// Entry point: wire config from env, build the pipeline, listen.
//
// Env:
//   BATTLEMETRICS   BM API token (without it the gateway answers "blocked: no-token")
//   BM_MAX_RPM      global upstream budget, requests/min (default 25)
//   BM_BURST        token-bucket burst (default 5)
//   BM_DISABLED     "true" => permanently blocked, zero upstream calls (test stacks)
//   BM_CONTACT      contact info baked into the User-Agent (BM etiquette)
//   BM_BASE_URL     upstream base override — point it at the Vercel relay
//                   (bm-edge-probe proxy) when the host IP can't reach BM
//   BM_RELAY_KEY    sent as x-relay-key (matches the relay's RELAY_KEY env)
//   PORT            listen port (default 3000; compose-internal only)

const { Limiter } = require("./lib/limiter.js");
const { Breaker } = require("./lib/breaker.js");
const { TtlCache } = require("./lib/ttlCache.js");
const { Ledger } = require("./lib/ledger.js");
const { createBmClient } = require("./lib/bmClient.js");
const { createPipeline } = require("./lib/pipeline.js");
const { buildApp } = require("./server.js");

const token = process.env.BATTLEMETRICS || "";
const disabled = String(process.env.BM_DISABLED).toLowerCase() === "true";
// BM allows this account 60 req/min and 15 req/s. The gateway's hard ceiling
// stays strictly below both — 59/min, burst 14 — and is baked in here so no
// env value (typo or otherwise) can ever push past it.
const MAX_RPM_CEILING = 59;
const BURST_CEILING = 14;
const maxRpm = Math.min(Number(process.env.BM_MAX_RPM) || 25, MAX_RPM_CEILING);
const burst = Math.min(Number(process.env.BM_BURST) || 5, BURST_CEILING);
const port = Number(process.env.PORT) || 3000;

const disabledReason = disabled ? "disabled" : !token ? "no-token" : null;

const limiter = new Limiter({ ratePerMin: maxRpm, burst });
const breaker = new Breaker({ disabledReason });
const cache = new TtlCache();
const ledger = new Ledger();
const baseUrl = process.env.BM_BASE_URL || undefined;
const bmClient = createBmClient({
	token,
	contact: process.env.BM_CONTACT || "",
	baseUrl,
	relayKey: process.env.BM_RELAY_KEY || "",
	version: require("./package.json").version,
});
const pipeline = createPipeline({ bmClient, limiter, breaker, cache, ledger });

const app = buildApp({
	pipeline,
	limiter,
	breaker,
	cache,
	ledger,
	config: { maxRpm, burst, hasToken: !!token },
});

limiter.start();
const server = app.listen(port, () => {
	console.log(
		`bm-gateway listening on ${port} — budget ${maxRpm}/min (burst ${burst})` +
			(baseUrl ? `, upstream via ${baseUrl}` : "") +
				(disabledReason ? `, upstream ${disabledReason.toUpperCase()}` : ""),
	);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
	process.on(sig, () => {
		limiter.stop();
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 3000).unref();
	});
}
