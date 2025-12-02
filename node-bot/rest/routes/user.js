const express = require('express');

module.exports = function (botManager) {
  const router = express.Router();

  router.post('/fcmListen', (req, res) => {
    const { androidId, securityToken, userId } = req.body;
    if (!androidId || !securityToken ) {return res.status(400).json({ error: 'Incomplete Json/Bot data' });}
    try {
      botManager.fcmListen(androidId, securityToken, userId)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt start FCMListener" });
    }
  });

  return router;
};