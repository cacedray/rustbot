const express = require('express');

module.exports = function (botManager) {
  const router = express.Router();

  router.post('/fcmListen', async (req, res) => {
    const { androidId, securityToken, userId } = req.body;
    if (!androidId || !securityToken) { return res.status(400).json({ error: 'Incomplete Json/Bot data' }); }
    try {
      const state = await botManager.fcmListen(androidId, securityToken, userId)
      const status = state ? "on" : "off";
      res.json({ state: status });
    } catch (err) {
      res.status(500).json({ error: "couldnt start FCMListener" });
      console.log(err);
    }
  });

  router.get('/getFCMState', (req, res) => {
    const { userId } = req.query;

    if (!userId) { return res.status(400).json({ error: 'Incomplete Json/Bot data' }); }
    try {
      const state = botManager.getFCMState(userId) ? "on" : "off";
      res.json({ state: state });
    } catch (err) {
      res.status(500).json({ error: "couldnt get FCM State" });
    }
  });

  return router;
};