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

/** Points the user's Rust+ pairing/alarm pushes at our device via the Rust Companion API. */
async function registerWithRustPlus(authToken, expoPushToken) {
	const response = await fetch("https://companion-rust.facepunch.com/api/push/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			AuthToken: authToken,
			DeviceId: DEVICE_ID,
			PushKind: 3,
			PushToken: expoPushToken,
		}),
	});
	if (!response.ok) {
		throw new Error(`companion push/register failed: ${response.status}`);
	}
}

/**
 * Server-side equivalent of `npx @liamcottle/rustplus.js fcm-register`, minus the
 * interactive Steam login: the caller supplies the Rust+ auth token (captured by
 * the dashboard's link flow + browser extension). Returns the credential blob in
 * the exact rustplus.config.json shape the backend already stores.
 */
async function registerRustPlusCredentials(authToken) {
	const fcmCredentials = await registerFCMDevice();
	const expoPushToken = await getExpoPushToken(fcmCredentials.fcm.token);
	await registerWithRustPlus(authToken, expoPushToken);
	return {
		fcm_credentials: fcmCredentials,
		expo_push_token: expoPushToken,
		rustplus_auth_token: authToken,
	};
}

module.exports = { registerRustPlusCredentials, registerFCMDevice, getExpoPushToken };
