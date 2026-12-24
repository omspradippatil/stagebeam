module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  if (process.env.TURN_URL) {
    const turnEntry = { urls: process.env.TURN_URL.split(',').map((u) => u.trim()).filter(Boolean) };
    if (process.env.TURN_USERNAME) turnEntry.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turnEntry.credential = process.env.TURN_CREDENTIAL;
    iceServers.push(turnEntry);
  }

  res.status(200).json({
    mode: 'hybrid-ws',
    httpsEnabled: true,
    relayWsUrl: process.env.RELAY_WS_URL || 'wss://stagebeam-relay.omspradippatil.workers.dev/ws',
    hasCustomTurn: Boolean(process.env.TURN_URL),
    iceServers,
    lanIps: [],
  });
};
