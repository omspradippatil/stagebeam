module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    mode: 'cloud-peerjs',
    httpsEnabled: true,
    signalingHost: '0.peerjs.com',
    lanIps: [],
  });
};
