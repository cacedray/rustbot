// Removes everything the friends / command-trust feature (v0.9.0, removed
// 2026-10-19) left in Mongo. Run against the `rustplusbot` database with
// mongosh --file, AFTER the code without the feature is deployed: the old code
// gates in-game commands on these lists, so clearing them under it would lock
// teammates out of !track and switches until the release lands.
//
//   DRY run (counts only, the default):  mongosh ... --file this.js
//   APPLY:                               mongosh ... --eval 'var APPLY=true' --file this.js
//
// Safe to re-run: every step is a no-op once done.

const apply = typeof APPLY !== "undefined" && APPLY === true;
const d = db.getSiblingDB("rustplusbot");

// Collections only the feature used. `notifications` was the friend-request
// bell's store (UserNotification), nothing else ever wrote to it.
const COLLECTIONS = ["friendships", "friend_requests", "notifications"];
const USER_FIELDS = ["trustedSteamIds", "officerSteamIds", "standingNames", "steamAvatar"];
const BOT_FIELDS = ["wipeAuthSteamIds", "authBypassed", "teamSteamIds", "dashboardShareSteamIds"];
// Spring's auto-index-creation named these after the @Indexed fields.
const BOT_INDEXES = ["teamSteamIds", "dashboardShareSteamIds"];

const has = (fields) => ({ $or: fields.map((f) => ({ [f]: { $exists: true } })) });
const unset = (fields) => ({ $unset: Object.fromEntries(fields.map((f) => [f, ""])) });
const existing = d.getCollectionNames();

print(apply ? "== APPLY" : "== DRY RUN (pass --eval 'var APPLY=true' to apply)");

for (const c of COLLECTIONS) {
	if (!existing.includes(c)) { print(`collection ${c}: absent`); continue; }
	print(`collection ${c}: ${d[c].countDocuments()} docs`);
	if (apply) print(`  dropped: ${d[c].drop()}`);
}

const users = d.users.countDocuments(has(USER_FIELDS));
print(`users carrying feature fields: ${users}`);
if (apply && users) print(`  modified: ${d.users.updateMany(has(USER_FIELDS), unset(USER_FIELDS)).modifiedCount}`);

const bots = d.rustplusbots.countDocuments(has(BOT_FIELDS));
print(`bots carrying feature fields: ${bots}`);
if (apply && bots) print(`  modified: ${d.rustplusbots.updateMany(has(BOT_FIELDS), unset(BOT_FIELDS)).modifiedCount}`);

const indexNames = d.rustplusbots.getIndexes().map((i) => i.name);
for (const name of BOT_INDEXES) {
	if (!indexNames.includes(name)) { print(`index rustplusbots.${name}: absent`); continue; }
	print(`index rustplusbots.${name}: present`);
	if (apply) { d.rustplusbots.dropIndex(name); print("  dropped"); }
}
