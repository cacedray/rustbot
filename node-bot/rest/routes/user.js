const express = require('express');
const { registerRustPlusCredentials } = require('../../fcm/fcmRegister');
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
  router.post('/fcmRegister', async (req, res) => {
    const { authToken } = req.body;
    if (!authToken) { return res.status(400).json({ error: 'authToken required' }); }
    try {
      const credentials = await registerRustPlusCredentials(authToken);
      res.json(credentials);
    } catch (err) {
      res.status(500).json({ error: 'fcm register failed' });
      // A user watching "Link with Rust+" spin forever is this line. It was the
      // only evidence of the PHONE_REGISTRATION_ERROR that blocked re-linking,
      // and it was being thrown away into an unscoped console.log.
      log.error('event=fcm.register.failed reason=%s', reason(err));
    }
  });

  // `desired` "on"/"off" makes the call idempotent (backend enforces the user's
  // persisted listener state on every reconnect); omitted = legacy toggle.
  router.post('/fcmListen', async (req, res) => {
    const { androidId, securityToken, userId, desired } = req.body;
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