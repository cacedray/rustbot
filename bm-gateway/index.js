// Entry point: wire config from env, build the pipeline, listen.
//
// Env:
//   BATTLEMETRICS   BM API token (without it the gateway answers "blocked: no-token")
//   BM_MAX_RPM      global upstream budget, requests/min (default 25)
//   BM_BURST        token-bucket burst (default 5)
//   BM_DISABLED     "true" => permanently blocked, zero upstream calls (test stacks)
//   BM_CONTACT      contact info baked into the User-Agent (BM etiquette)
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
const maxRpm = Number(process.env.BM_MAX_RPM) || 25;
const burst = Number(process.env.BM_BURST) || 5;
const port = Number(process.env.PORT) || 3000;

const disabledReason = disabled ? "disabled" : !token ? "no-token" : null;

const limiter = new Limiter({ ratePerMin: maxRpm, burst });
const breaker = new Breaker({ disabledReason });
const cache = new TtlCache();
const ledger = new Ledger();
const bmClient = createBmClient({
	token,
	contact: process.env.BM_CONTACT || "",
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
