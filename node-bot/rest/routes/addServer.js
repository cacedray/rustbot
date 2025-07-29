const express = require('express');

module.exports = function (bot) {
  const router = express.Router();

  router.post('/new', (req, res) => {
    const { message } = req.body;
    if (!message) return res.status(400).json({ error: 'Missing message' });
    try {
      bot.addServer(message)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt add Server" });
    }
  });

  return router;
};