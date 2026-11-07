const AndroidFCM = require("@liamcottle/push-receiver/src/android/fcm");
const crypto = require("crypto");

// Public identifiers of the official Rust+ Android app — the same constants
// `npx @liamcottle/rustplus.js fcm-register` uses. Not secrets.
const API_KEY = "AIzaSyB5y2y-Tzqb4-I4Qnlsh_9naYv_TD8pCvY";
const PROJECT_ID = "rust-companion-app";
const GCM_SENDER_ID = "976529667804";
const GMS_APP_ID = "1:976529667804:android:d6f1ddeb4403b338fea619";
const ANDROID_PACKAGE_NAME = "com.facepunch.rust.companion";
const ANDROID_PACKAGE_CERT = "E28D05345FB78A7A1A63D70F4A302DBF426CA5AD";
const EXPO_PROJECT_ID = "49451aca-a822-41e6-ad59-955718d0ff9c";

/** Mints a fresh FCM device identity (Firebase installation + GCM check-in + register). */
async function registerFCMDevice() {
	return AndroidFCM.register(
		API_KEY,
		PROJECT_ID,
		GCM_SENDER_ID,
		GMS_APP_ID,
		ANDROID_PACKAGE_NAME,
		ANDROID_PACKAGE_CERT,
	);
}

/** Exchanges the FCM token for the Expo push token Facepunch actually sends to. */
async function getExpoPushToken(fcmToken) {
	const response = await fetch("https://exp.host/--/api/v2/push/getExpoPushToken", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			type: "fcm",
			deviceId: crypto.randomUUID(),
			development: false,
			appId: ANDROID_PACKAGE_NAME,
			deviceToken: fcmToken,
			projectId: EXPO_PROJECT_ID,
		}),
	});
	if (!response.ok) {
		throw new Error(`getExpoPushToken failed: ${response.status}`);
	}
	const json = await response.json();
	return json.data.expoPushToken;
}

// Facepunch keys push registrations by (Steam account, DeviceId): the LAST
// registration for a pair wins. With one hard-coded id, a second stack linking
// the same Steam account silently STEALS prod's pairings (observed 2026-07 on
// the since-deleted test stack — the "DeviceId split"; dev sets
// FCM_DEVICE_ID=rustplus-mono-dev for this reason). Per-stack override via
// FCM_DEVICE_ID; the default stays prod's historical value so existing prod
// registrations are untouched.
const DEVICE_ID = process.env.FCM_DEVICE_ID || "rustplus-mono";

const PUSH_REGISTER_URL = "https://companion-rust.facepunch.com/api/push/register";
const PUSH_REGISTER_TIMEOUT_MS = 15000;

/**
 * One push/register call, answered rather than thrown: {ok, status, token}.
 *
 * Facepunch answers 200 {"token": "<new 14-day account token>"} here
 * (measured 2026-11-06, docs/rustplus-relay.md section 2). That body used to be
 * thrown away; it is now how the account token gets refreshed weekly
 * (POST /user/refreshAuthToken) and what the link flow hands the backend.
 * Throws only when Facepunch could not be reached at all.
 *
 * Callers check the relay gate first: while it is tripped there are zero
 * requests to companion-rust.facepunch.com, and this is one.
 */
async function pushRegister(authToken, expoPushToken, fetchImpl = fetch) {
	const response = await fetchImpl(PUSH_REGISTER_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			AuthToken: authToken,
			DeviceId: DEVICE_ID,
			PushKind: 3,
			PushToken: expoPushToken,
		}),
		signal: AbortSignal.timeout(PUSH_REGISTER_TIMEOUT_MS),
	});
	let token = null;
	if (response.ok) {
		try {
			const json = await response.json();
			token = json && typeof json.token === "string" && json.token ? json.token : null;
		} catch {
			token = null;
		}
	}
	return { ok: response.ok, status: response.status, token };
}

/**
 * Points the user's Rust+ pairing/alarm pushes at our device via the Rust
 * Companion API. Resolves the fresh account token Facepunch returns (null if
 * the body carried none). A refusal throws with `err.status` set, so the
 * caller can count it toward the relay gate (BotManager.linkRustPlus).
 * `pushRegisterFn` is the gated/budgeted call BotManager hands in.
 */
//
// Every error out of THIS call is tagged `err.facepunch = true` (except the
// gate/budget refusals the caller's own wrapper throws before calling out).
// Only tagged errors may count toward the relay gate: the FCM, GCM and Expo
// steps before it throw errors that carry an HTTP `.status` too (push-receiver
// and axios), and those are Google's and Expo's answers, not Facepunch's.
async function registerWithRustPlus(authToken, expoPushToken, pushRegisterFn = pushRegister) {
	let res;
	try {
		res = await pushRegisterFn(authToken, expoPushToken);
	} catch (err) {
		if (err && !err.gateClosed && !err.budget) err.facepunch = true;
		throw err;
	}
	if (!res.ok) {
		const err = new Error(`companion push/register failed: ${res.status}`);
		err.status = res.status;
		err.facepunch = true;
		throw err;
	}
	return res.token;
}

/**
 * Server-side equivalent of `npx @liamcottle/rustplus.js fcm-register`, minus the
 * interactive Steam login: the caller supplies the Rust+ auth token (captured by
 * the dashboard's link flow + browser extension). Returns the credential blob in
 * the exact rustplus.config.json shape the backend already stores.
 */
//
// `rustplus_auth_token` is the token Facepunch hands back from push/register
// (a fresh 14-day one), falling back to the captured one if the body had
// none. `device_id` is the DeviceId this stack registered under: the weekly
// refresh only ever re-registers credentials made under its own id.
async function registerRustPlusCredentials(authToken, pushRegisterFn = pushRegister) {
	const fcmCredentials = await registerFCMDevice();
	const expoPushToken = await getExpoPushToken(fcmCredentials.fcm.token);
	const returnedToken = await registerWithRustPlus(authToken, expoPushToken, pushRegisterFn);
	return {
		fcm_credentials: fcmCredentials,
		expo_push_token: expoPushToken,
		rustplus_auth_token: returnedToken || authToken,
		device_id: DEVICE_ID,
	};
}

module.exports = {
	registerRustPlusCredentials,
	registerFCMDevice,
	getExpoPushToken,
	pushRegister,
	// Exported for its error tagging (err.facepunch), which the relay gate's
	// link-flow counting depends on; takes the push/register call injected.
	registerWithRustPlus,
	DEVICE_ID,
};
