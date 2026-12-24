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
    mode: 'cloud-peerjs',
    httpsEnabled: true,
    signalingHost: process.env.PEERJS_HOST || '0.peerjs.com',
    signalingPort: Number(process.env.PEERJS_PORT || 443),
    signalingPath: process.env.PEERJS_PATH || '/',
    iceServers,
    lanIps: [],
  });
};
