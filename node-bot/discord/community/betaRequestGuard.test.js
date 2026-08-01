const test = require("node:test");
const assert = require("node:assert");
const { BetaAccess } = require("./betaAccess.js");

// #request-beta-access is visible to @everyone with ADD_REACTIONS, and the
// server is joinable from the public invite. handleRequest ran five Discord
// round trips before it reached `pending.set`, which was the only duplicate
// check — so every click inside that ~1-2s window minted its own review card
// with two bot reactions in the staff channel. A member clicking for a minute
// produced dozens, three API writes apiece against the bot's shared rate limit,
// and `pending` kept only the last card id so the guard stayed wrong afterwards.

function rig({ requestDelayMs = 20 } = {}) {
  const beta = Object.create(BetaAccess.prototype);
  beta.pending = new Map();
  beta.inFlight = new Set();
  beta.inFlightRequests = new Set();
  beta.lastRequestAt = new Map();
  beta.cards = [];
  // Stand in for requestOnce's Discord work: slow, then records the request.
  beta.requestOnce = async (reaction, user) => {
    await new Promise((r) => setTimeout(r, requestDelayMs));
    beta.lastRequestAt.set(user.id, Date.now());
    beta.cards.push(user.id);
    beta.pending.set(user.id, `card-${beta.cards.length}`);
  };
  return beta;
}

const user = { id: "u1", tag: "mallory#1" };

test("a click loop produces one card, not one per click", async () => {
  const beta = rig();

  await Promise.all(
    Array.from({ length: 20 }, () => beta.handleRequest({}, user)),
  );

  assert.strictEqual(beta.cards.length, 1);
});

test("the guard is released, so a later genuine request still works", async () => {
  const beta = rig();

  await beta.handleRequest({}, user);
  beta.pending.delete(user.id); // staff handled it
  await beta.handleRequest({}, user);

  assert.strictEqual(beta.cards.length, 2);
  assert.strictEqual(beta.inFlightRequests.size, 0);
});

test("the guard is released even when the request throws", async () => {
  const beta = rig();
  beta.requestOnce = async () => {
    throw new Error("discord 500");
  };

  await assert.rejects(() => beta.handleRequest({}, user));

  assert.strictEqual(beta.inFlightRequests.size, 0);
});

test("one member's flood does not block another member's request", async () => {
  const beta = rig();
  const other = { id: "u2", tag: "nils#1" };

  await Promise.all([
    beta.handleRequest({}, user),
    beta.handleRequest({}, user),
    beta.handleRequest({}, other),
  ]);

  assert.deepStrictEqual(beta.cards.sort(), ["u1", "u2"]);
});

test("the cooldown is a real duration, not a placeholder", () => {
  assert.ok(BetaAccess.REQUEST_COOLDOWN_MS >= 60_000);
});
