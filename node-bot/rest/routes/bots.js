const express = require('express');

module.exports = function (rustplusbot) {
  const router = express.Router();

  router.post('/new', (req, res) => {
    console.log("new bot creation.")
    const botCred  = req.body;
    if (!botCred) return res.status(400).json({ error: 'Missing body' });
    try {
      rustplusbot.addServer(botCred)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt add Server" });
    }
  });

  router.post('/start', (req, res) => {
    const { botId } = req.body;
    if (!botId) {return res.status(400).json({ error: 'Missing botId' });}
    try {
      rustplusbot.startServer(botId)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt start Server" });
    }
  });

  router.post('/stop', (req, res) => {
    const { botId } = req.body;
    if (!botId) return res.status(400).json({ error: 'Missing botId' });
    try {
      rustplusbot.stopServer(botId)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt stop Server" });
    }
  });

  router.post('/delete', (req, res) => {
    const { botId } = req.body;
    if (!botId) return res.status(400).json({ error: 'Missing botId' });
    try {
      rustplusbot.deleteBot(botId)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt delete Server" });
    }
  });

  return router;
};