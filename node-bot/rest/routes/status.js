const express = require('express');

module.exports = function (bot) {
  const router = express.Router();

  router.get('/', (req, res) => {
    try {
      const status = bot.getStatus();
      res.json(status);
    } catch (err) {
      console.error('Error getting bot status:', err);
      res.status(500).json({ error: 'Failed to get bot status' });
    }
  });

  return router;
};