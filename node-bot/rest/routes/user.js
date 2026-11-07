const express = require('express');
const { makeLog } = require('../../util/log');

const log = makeLog('rest:user');

// Errors here are logged by MESSAGE, never as the whole object. This route
// handles Rust+ credential registration, and the rejected values coming back
// from Facepunch/Firebase routinely carry the request that produced them -
// which means the auth token. `console.log(err)` printed that in full, into the
// node console ring, which the admin panel renders in a browser. Same reasoning
// as stripping the assertions out of the nginx access log.
function reason(err) {
  if (!err) return 'unknown';
  return String(err.message || err.code || err).slice(0, 300);
}

module.exports = function (botManager) {
  const router = express.Router();

  // Full `fcm-register` equivalent, driven by the dashboard "Link with Rust+" flow.
  // Expects: { authToken } in body — the Rust+ auth token from the Steam login popup.
  // Returns the rustplus.config.json-shaped credential blob (the backend persists it).
  //
  // The blob now carries `device_id` (this stack's FCM_DEVICE_ID) and, as
  // `rustplus_auth_token`, the fresh token Facepunch returns from push/register
  // (the captured one if it returned none). push/register is a request to
  // companion-rust.facepunch.com, so a closed relay gate refuses the link with
  // 503 gate_closed before anything is called (docs/rustplus-relay.md s4), and
  // the stack-wide push/register budget (shared with the weekly refresh)
  // answers 429 {error:"budget"}. A Facepunch refusal counts toward the gate
  // as pseudo-bot `link:<userId>` (`userId` from the body).
  router.post('/fcmRegister', async (req, res) => {
    const { authToken, userId } = req.body || {};
    if (!authToken) { return res.status(400).json({ error: 'authToken required' }); }
    try {
      const { status, body, error } = await botManager.linkRustPlus(authToken, userId);
      if (status >= 500) {
        // A user watching "Link with Rust+" spin forever is this line. It was the
        // only evidence of the PHONE_REGISTRATION_ERROR that blocked re-linking,
        // and it was being thrown away into an unscoped console.log.
        log.error('event=fcm.register.failed userId=%s reason=%s', userId || 'unknown', reason(error));
      }
      res.status(status).json(body);
    } catch (err) {
      res.status(500).json({ error: 'fcm register failed' });
      log.error('event=fcm.register.failed userId=%s reason=%s', userId || 'unknown', reason(err));
    }
  });

  // `desired` "on"/"off" makes the call idempotent (backend enforces the user's
  // persisted listener state on every reconnect); omitted = legacy toggle.
  router.post('/fcmListen', async (req, res) => {
    const { androidId, securityToken, userId, desired } = req.body || {};
    if (!androidId || !securityToken) { return res.status(400).json({ error: 'Incomplete Json/Bot data' }); }
    try {
      const state = await botManager.fcmListen(androidId, securityToken, userId, desired)
      const status = state ? "on" : "off";
      res.json({ state: status });
    } catch (err) {
      res.status(500).json({ error: "couldnt start FCMListener" });
      log.error('event=fcm.listen.failed userId=%s reason=%s', userId, reason(err));
    }
  });

  // POST /user/authToken {token, botIds: [...]} — the backend hands THESE bots
  // this token (after a link or a refresh). Tokens are per bot: it is applied
  // only to running bots in the list whose Steam account is the token's
  // steamId claim, and wakes those parked on relink_needed. Without botIds it
  // is accepted (200) and applied to no bot.
  //   200 {ok:true, steamId, applied:[botId], skipped:[{botId, reason}]}
  //   400 token missing / unreadable, or botIds not an array of ids
  router.post('/authToken', (req, res) => {
    const { token, botIds } = req.body || {};
    if (!token || typeof token !== 'string') { return res.status(400).json({ error: 'token required' }); }
    if (
      botIds !== undefined &&
      (!Array.isArray(botIds) || botIds.some((id) => typeof id !== 'string' || !id))
    ) {
      return res.status(400).json({ error: 'botIds must be an array of bot ids' });
    }
    const result = botManager.applyAuthToken(token, botIds);
    if (!result.ok) { return res.status(400).json({ error: 'unreadable_token' }); }
    res.json(result);
  });

  // POST /user/refreshAuthToken {authToken, expoPushToken, deviceId} — the
  // backend's weekly refresh pass (docs/rustplus-relay.md section 6).
  //   200 {token} | 403 | 409 device_mismatch | 429 | 503 gate_closed
  router.post('/refreshAuthToken', async (req, res) => {
    try {
      const { status, body } = await botManager.refreshAuthToken(req.body || {});
      res.status(status).json(body);
    } catch (err) {
      log.error('event=token.refresh.failed reason=%s', reason(err));
      res.status(500).json({ error: 'refresh failed' });
    }
  });

  router.get('/getFCMState', (req, res) => {
    const { userId } = req.query;

    if (!userId) { return res.status(400).json({ error: 'Incomplete Json/Bot data' }); }
    try {
      const state = botManager.getFCMState(userId) ? "on" : "off";
      res.json({ state: state });
    } catch (err) {
      log.warn('event=fcm.state.failed userId=%s reason=%s', userId, reason(err));
      res.status(500).json({ error: "couldnt get FCM State" });
    }
  });

  // Discord connection management

  // Add or update a Discord connection for a user
  // Expects: { userId, guildId, channelId } in body
  router.post('/discord/connect', (req, res) => {
    const { userId, guildId, channelId } = req.body;

    if (!userId || !guildId || !channelId) {
      return res.status(400).json({ error: 'userId, guildId and channelId are required' });
    }

    try {
      botManager.setDiscordConnection(userId, guildId, channelId);
      res.json({ success: true });
    } catch (err) {
      log.error('event=discord.connect.failed userId=%s reason=%s', userId, reason(err));
      res.status(500).json({ error: 'couldnt set Discord connection' });
    }
  });

  // Get the Discord connection for a user
  // Expects: ?userId=...
  router.get('/discord/connection', (req, res) => {
    const { userId } = req.query;

    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
    }

    try {
      const connection = botManager.getDiscordConnection(userId);
      if (!connection) {
        return res.status(404).json({ error: 'No Discord connection for user' });
      }
      res.json(connection);
    } catch (err) {
      log.error('event=discord.connection.failed userId=%s reason=%s', userId, reason(err));
      res.status(500).json({ error: 'couldnt get Discord connection' });
    }
  });

  // Remove a Discord connection for a user
  // Expects: { userId } in body
  router.post('/discord/disconnect', (req, res) => {
    const { userId } = req.body;

    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
    }

    try {
      botManager.removeDiscordConnection(userId);
      res.json({ success: true });
    } catch (err) {
      log.error('event=discord.disconnect.failed userId=%s reason=%s', userId, reason(err));
      res.status(500).json({ error: 'couldnt remove Discord connection' });
    }
  });

  return router;
};