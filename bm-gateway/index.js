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
//   BM_CALLER_RPM   per-caller share of the budget, uncached requests/min
//                   (default 15) — one bot cannot starve the others
//   BM_GATEWAY_KEY  REQUIRED shared secret every caller presents as x-gateway-key
//   PORT            listen port (default 3000; compose-internal only)

const { Limiter } = require("./lib/limiter.js");
const { Breaker } = require("./lib/breaker.js");
const { TtlCache } = require("./lib/ttlCache.js");
const { Ledger } = require("./lib/ledger.js");
const { createBmClient } = require("./lib/bmClient.js");
const { createPipeline } = require("./lib/pipeline.js");
const { CallerQuota, IDLE_EVICT_MS } = require("./lib/callerQuota.js");
const { requireGatewayKey } = require("./lib/gatewayKey.js");
const { buildApp } = require("./server.js");

// Throws when unset. The gateway holds the BM token and a fleet-wide budget;
// listening without a credential is the state this replaces.
const gatewayKey = requireGatewayKey();

const token = process.env.BATTLEMETRICS || "";
const disabled = String(process.env.BM_DISABLED).toLowerCase() === "true";
// MEASURED, not assumed (2026-07-28): an authenticated request from the cloud
// box came back with `x-rate-limit-limit: 300`, so this account's ceiling is
// 300 req/min — not the 60 that was written here for months. The old figure
// capped the gateway at ~20% of the real allowance.
//
// The per-SECOND limit is NOT in the response headers, so the old 15/s figure
// is still unverified. Burst therefore stays at 14: burst is exactly what
// trips a per-second limit, and there is no evidence to raise it on. Raise it
// only against a documented or observed number.
//
// Both remain baked in so no env value (typo or otherwise) can push past them.
const MAX_RPM_CEILING = 290;
const BURST_CEILING = 14;
const maxRpm = Math.min(Number(process.env.BM_MAX_RPM) || 25, MAX_RPM_CEILING);
const burst = Math.min(Number(process.env.BM_BURST) || 5, BURST_CEILING);
const port = Number(process.env.PORT) || 3000;

const baseUrl = process.env.BM_BASE_URL || undefined;

// "relay-anon" is a SENTINEL, not a credential: it means "no local token, the
// relay decides auth". Fired at the real BattleMetrics API it is a guaranteed
// 401, which classifyUpstream reads as kind "auth" and turns into a 30-minute
// breaker trip on the first request — tracking dies stack-wide with a
// misleading "token rejected". A config that can only ever fail should say so
// at startup instead, so this reads as the no-token case it actually is.
const RELAY_SENTINEL = "relay-anon";
const relayless = !baseUrl || baseUrl === "https://api.battlemetrics.com";
const sentinelAtRealApi = relayless && token === RELAY_SENTINEL;

const disabledReason = disabled
	? "disabled"
	: !token || sentinelAtRealApi
		? "no-token"
		: null;

if (sentinelAtRealApi) {
	console.log(
		"[gateway] BATTLEMETRICS is the relay-anon sentinel but upstream is the real API — " +
			"set a real token, or point BM_BASE_URL at the relay. Upstream stays OFF.",
	);
}

const limiter = new Limiter({ ratePerMin: maxRpm, burst });
const breaker = new Breaker({ disabledReason });
const cache = new TtlCache();
const ledger = new Ledger();
const bmClient = createBmClient({
	token,
	contact: process.env.BM_CONTACT || "",
	baseUrl,
	relayKey: process.env.BM_RELAY_KEY || "",
	version: require("./package.json").version,
});
// One bot must not be able to spend the whole stack's budget: the limiter is
// fair between request kinds and blind to which tenant is asking.
const callerRpm = Number(process.env.BM_CALLER_RPM) || 15;
const callerQuota = new CallerQuota({ ratePerMin: callerRpm, burst: callerRpm });
const callerSweep = setInterval(() => callerQuota.sweep(), IDLE_EVICT_MS);
callerSweep.unref();

const pipeline = createPipeline({ bmClient, limiter, breaker, cache, ledger, callerQuota });

const app = buildApp({
	pipeline,
	limiter,
	breaker,
	cache,
	ledger,
	callerQuota,
	gatewayKey,
	config: { maxRpm, burst, hasToken: !!token },
});

limiter.start();
const server = app.listen(port, () => {
	console.log(
		`bm-gateway listening on ${port} — budget ${maxRpm}/min (burst ${burst}), ` +
			`per-caller ${callerRpm}/min` +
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
