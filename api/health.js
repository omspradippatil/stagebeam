module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    service: 'StageBeam',
    mode: 'hybrid-ws',
    relay: process.env.RELAY_WS_URL || 'wss://stagebeam-relay.omspradippatil.workers.dev/ws',
    timestamp: new Date().toISOString(),
  });
};
