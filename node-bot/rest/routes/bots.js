const express = require('express');

module.exports = function (botManager) {
  const router = express.Router();

  router.get('/name', (req, res) => {
    const { botId } = req.query
    if (!botId) {
      return res.status(400).json({ error: "botId required" });
    }

    try {
      res.text(botManager.getServerName(botId));  
    } catch (err) {
      res.status(500).json({ error: "couldnt find servername"})
    }
  });

  router.post('/start', (req, res) => {
    console.log(req.body)
    const { id, ip, port, steam, token } = req.body;
    if (!id || !ip || !port || !steam || !token) {return res.status(400).json({ error: 'Incomplete Json/Bot data' });}
    try {
      botManager.startServer(id, ip, port, steam, token)
      //TODO: MAKE THIS PROPER: IF A RUSTBOT STARTED AND IS CONNECT RETURN SUCCESS OTHERWISE CALL ERR
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt start Server" });
    }
  });

  router.get('/running', (req, res) => {
    try {
      res.json(botManager.getStatus());  
    } catch (err) {
      res.status(500).json({ error: "Error getting running servers"})
    }
  });

  router.post('/stop', (req, res) => {
    const { botId } = req.query;
    if (!botId) return res.status(400).json({ error: 'Missing botId' });
    try {
      botManager.stopServer(botId)
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "couldnt stop Server" });
    }
  });

  return router;
};