'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const NO_HTTPS = process.env.NO_HTTPS === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERTS_DIR = path.join(__dirname, 'certs');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MB safety cap for signaling JSON

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const ROUTE_MAP = {
  '/': 'index.html',
  '/projector': 'projector.html',
  '/projector/': 'projector.html',
  '/send': 'send.html',
  '/send/': 'send.html',
  '/control': 'send.html',
  '/control/': 'send.html',
  '/privacy': 'privacy.html',
  '/privacy/': 'privacy.html',
  '/terms': 'terms.html',
  '/terms/': 'terms.html',
};

// ---------------------------------------------------------------------------
// Network & Self-Signed TLS Helpers (so getDisplayMedia works over LAN IP)
// ---------------------------------------------------------------------------

function getLanIps() {
  const ips = [];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return Array.from(new Set(ips));
}

function ensureTlsCredentials(lanIps) {
  if (NO_HTTPS) return null;

  const keyPath = process.env.TLS_KEY_PATH || path.join(CERTS_DIR, 'key.pem');
  const certPath = process.env.TLS_CERT_PATH || path.join(CERTS_DIR, 'cert.pem');
  const metaPath = path.join(CERTS_DIR, 'sans.json');
  const currentSans = ['127.0.0.1', ...lanIps].sort();

  // Reuse existing cert if present and SANs still match current LAN IPs
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    if (process.env.TLS_KEY_PATH || process.env.TLS_CERT_PATH) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
    try {
      const savedSans = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (JSON.stringify(savedSans) === JSON.stringify(currentSans)) {
        return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
      }
    } catch {
      // Regenerate below if metadata missing/corrupt
    }
  }

  try {
    fs.mkdirSync(CERTS_DIR, { recursive: true });
    const sanEntries = ['DNS:localhost', ...currentSans.map((ip) => `IP:${ip}`)].join(',');
    const extPath = path.join(CERTS_DIR, 'openssl-ext.cnf');
    const cnfContent = [
      '[req]',
      'distinguished_name = req_dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '[req_dn]',
      'CN = BeamLink Local Projector',
      '[v3_req]',
      'basicConstraints = CA:FALSE',
      'keyUsage = digitalSignature, keyEncipherment',
      'extendedKeyUsage = serverAuth',
      `subjectAltName = ${sanEntries}`,
      '',
    ].join('\n');

    fs.writeFileSync(extPath, cnfContent, 'utf8');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '365',
        '-config',
        extPath,
      ],
      { stdio: 'pipe' }
    );
    fs.writeFileSync(metaPath, JSON.stringify(currentSans), 'utf8');
    try {
      fs.unlinkSync(extPath);
    } catch {
      // Non-fatal cleanup
    }
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  } catch (err) {
    console.warn('[BeamLink] Could not generate self-signed HTTPS certificate:', err.message);
    console.warn('[BeamLink] Running HTTP only. Remote LAN PCs need HTTPS for screen sharing.');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Implementation
// ---------------------------------------------------------------------------

function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

class WsClient {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.closed = false;
    this.isAlive = true;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;

    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => this._handleData(chunk));
    this.socket.on('close', () => this._emitClose());
    this.socket.on('error', () => this._emitClose());
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    try {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      this.socket.write(encodeFrame(0x01, payload));
    } catch {
      this._emitClose();
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x09, Buffer.alloc(0)));
    } catch {
      this._emitClose();
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    if (!this.socket.destroyed) {
      try {
        const buf = Buffer.alloc(2);
        buf.writeUInt16BE(code, 0);
        this.socket.write(encodeFrame(0x08, buf));
        this.socket.end();
      } catch {
        this.socket.destroy();
      }
    }
    this.onClose(this);
  }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    this.onClose(this);
  }

  _handleData(chunk) {
    this.isAlive = true;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009);
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (this.buffer.length < frameLen) return;

      let payload;
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        const data = this.buffer.subarray(offset + 4, frameLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = data[i] ^ mask[i & 3];
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, frameLen));
      }

      this.buffer = this.buffer.subarray(frameLen);

      if (opcode === 0x08) {
        // Close
        this.close(1000);
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        if (!this.socket.destroyed) {
          this.socket.write(encodeFrame(0x0a, payload));
        }
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          if (opcode === 0x01) {
            this.onMessage(this, payload.toString('utf8'));
          }
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
      } else if (opcode === 0x00 && this.fragmentOpcode !== null) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = null;
          if (full.length > MAX_PAYLOAD_BYTES) {
            this.close(1009);
            return;
          }
          if (op === 0x01) {
            this.onMessage(this, full.toString('utf8'));
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pairing Room State & Signaling Logic
// ---------------------------------------------------------------------------

/**
 * rooms: Map<code, {
 *   code: string,
 *   projector: WsClient,
 *   sender: WsClient | null,
 *   createdAt: number,
 *   sharing: boolean,
 *   blanked: boolean
 * }>
 */
const rooms = new Map();
const clients = new Set();
const clientMeta = new WeakMap(); // WsClient -> { role: 'projector'|'sender'|null, code: string|null }

function generateRoomCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!rooms.has(code)) return code;
  }
  throw new Error('Unable to allocate unique room code');
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '').slice(0, 6);
}

function detachClientFromRoom(ws, reason = 'peer-left') {
  const meta = clientMeta.get(ws);
  if (!meta || !meta.code) return;

  const room = rooms.get(meta.code);
  const oldRole = meta.role;
  meta.role = null;
  meta.code = null;

  if (!room) return;

  if (oldRole === 'projector' && room.projector === ws) {
    if (room.sender) {
      room.sender.sendJson({ type: 'peer-left', role: 'projector', reason });
      const sMeta = clientMeta.get(room.sender);
      if (sMeta) {
        sMeta.code = null;
        sMeta.role = null;
      }
    }
    rooms.delete(room.code);
  } else if (oldRole === 'sender' && room.sender === ws) {
    room.sender = null;
    room.sharing = false;
    room.blanked = false;
    if (room.projector) {
      room.projector.sendJson({ type: 'peer-left', role: 'sender', reason });
    }
  }
}

function handleSignalingMessage(ws, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    ws.sendJson({ type: 'error', message: 'Invalid signaling message.' });
    return;
  }

  if (!msg || typeof msg.type !== 'string') return;
  const meta = clientMeta.get(ws) || { role: null, code: null };

  switch (msg.type) {
    case 'register-projector': {
      detachClientFromRoom(ws, 're-registered');
      const requested = normalizeCode(msg.preferredCode);
      const code = requested.length === 6 && !rooms.has(requested) ? requested : generateRoomCode();
      rooms.set(code, {
        code,
        projector: ws,
        sender: null,
        createdAt: Date.now(),
        sharing: false,
        blanked: false,
      });
      meta.role = 'projector';
      meta.code = code;
      clientMeta.set(ws, meta);
      ws.sendJson({ type: 'room-created', code });
      break;
    }

    case 'refresh-code': {
      if (meta.role !== 'projector' || !meta.code) return;
      const room = rooms.get(meta.code);
      if (!room || room.projector !== ws) return;
      if (room.sender) {
        room.sender.sendJson({ type: 'peer-left', role: 'projector', reason: 'code-refreshed' });
        const sMeta = clientMeta.get(room.sender);
        if (sMeta) {
          sMeta.code = null;
          sMeta.role = null;
        }
      }
      rooms.delete(room.code);
      const newCode = generateRoomCode();
      rooms.set(newCode, {
        code: newCode,
        projector: ws,
        sender: null,
        createdAt: Date.now(),
        sharing: false,
        blanked: false,
      });
      meta.code = newCode;
      clientMeta.set(ws, meta);
      ws.sendJson({ type: 'room-created', code: newCode });
      break;
    }

    case 'join-room': {
      const code = normalizeCode(msg.code);
      if (code.length !== 6) {
        ws.sendJson({ type: 'join-error', code, message: 'Enter a 6-digit projector code.' });
        return;
      }
      const room = rooms.get(code);
      if (!room || !room.projector) {
        ws.sendJson({
          type: 'join-error',
          code,
          message: 'No projector found for that code. Check the screen and try again.',
        });
        return;
      }
      if (room.sender && room.sender !== ws && !msg.takeover) {
        ws.sendJson({
          type: 'join-error',
          code,
          inUse: true,
          message: 'Another control PC is already connected to this projector.',
        });
        return;
      }

      detachClientFromRoom(ws, 'switched-room');

      if (room.sender && room.sender !== ws) {
        room.sender.sendJson({ type: 'replaced', message: 'Another control PC took over this projector.' });
        const prevMeta = clientMeta.get(room.sender);
        if (prevMeta) {
          prevMeta.code = null;
          prevMeta.role = null;
        }
      }

      room.sender = ws;
      room.sharing = false;
      room.blanked = false;
      meta.role = 'sender';
      meta.code = code;
      clientMeta.set(ws, meta);

      ws.sendJson({ type: 'joined', code });
      room.projector.sendJson({ type: 'sender-joined', code });
      break;
    }

    case 'signal': {
      // Relay WebRTC SDP offers, answers, and ICE candidates between paired peers
      if (!meta.code) return;
      const room = rooms.get(meta.code);
      if (!room) return;
      const target = meta.role === 'sender' ? room.projector : room.sender;
      if (target) {
        target.sendJson({
          type: 'signal',
          from: meta.role,
          data: msg.data,
        });
      }
      break;
    }

    case 'share-state': {
      if (meta.role !== 'sender' || !meta.code) return;
      const room = rooms.get(meta.code);
      if (!room || room.sender !== ws) return;
      room.sharing = Boolean(msg.sharing);
      if (!room.sharing) room.blanked = false;
      if (room.projector) {
        room.projector.sendJson({
          type: 'share-state',
          sharing: room.sharing,
          label: typeof msg.label === 'string' ? msg.label.slice(0, 80) : '',
          blanked: room.blanked,
        });
      }
      break;
    }

    case 'blank-state': {
      if (meta.role !== 'sender' || !meta.code) return;
      const room = rooms.get(meta.code);
      if (!room || room.sender !== ws) return;
      room.blanked = Boolean(msg.blanked);
      if (room.projector) {
        room.projector.sendJson({
          type: 'blank-state',
          blanked: room.blanked,
        });
      }
      break;
    }

    case 'request-disconnect': {
      detachClientFromRoom(ws, 'user-disconnect');
      ws.sendJson({ type: 'disconnected' });
      break;
    }

    case 'ping': {
      ws.sendJson({ type: 'pong' });
      break;
    }

    default:
      break;
  }
}

function attachWebSocketServer(server) {
  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const key = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ];
    socket.write(headers.join('\r\n'));

    const client = new WsClient(
      socket,
      (ws, text) => handleSignalingMessage(ws, text),
      (ws) => {
        clients.delete(ws);
        detachClientFromRoom(ws, 'connection-closed');
      }
    );

    clients.add(client);
    clientMeta.set(client, { role: null, code: null });
  });
}

// Keepalive sweep every 25s
const heartbeatTimer = setInterval(() => {
  for (const client of clients) {
    if (!client.isAlive) {
      client.close(1001);
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 25000);
heartbeatTimer.unref();

// ---------------------------------------------------------------------------
// HTTP Request Handler
// ---------------------------------------------------------------------------

let serverState = {
  httpsEnabled: false,
  httpPort: PORT,
  httpsPort: HTTPS_PORT,
  lanIps: [],
};

function createRequestHandler() {
  return (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    // Security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');

    if (pathname === '/api/info') {
      const ips = getLanIps();
      serverState.lanIps = ips;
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
      const body = JSON.stringify({
        mode: 'local-ws',
        httpsEnabled: serverState.httpsEnabled,
        httpPort: serverState.httpPort,
        httpsPort: serverState.httpsPort,
        iceServers,
        lanIps: ips,
        activeRooms: rooms.size,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }

    const mapped = ROUTE_MAP[pathname] || pathname.replace(/^\/+/, '');
    const resolved = path.resolve(PUBLIC_DIR, mapped);

    // Prevent directory traversal
    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.readFile(resolved, (err, data) => {
      if (err) {
        if (err.code === 'ENOENT') {
          const notFoundPage = path.join(PUBLIC_DIR, '404.html');
          fs.readFile(notFoundPage, (nfErr, nfData) => {
            if (!nfErr) {
              res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(nfData);
            } else {
              res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Not Found');
            }
          });
        } else {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Internal Server Error');
        }
        return;
      }

      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      });
      res.end(data);
    });
  };
}

// ---------------------------------------------------------------------------
// Start Servers
// ---------------------------------------------------------------------------

const lanIps = getLanIps();
serverState.lanIps = lanIps;

const httpServer = http.createServer(createRequestHandler());
attachWebSocketServer(httpServer);

const tlsCreds = ensureTlsCredentials(lanIps);
let httpsServer = null;

if (tlsCreds) {
  httpsServer = https.createServer(tlsCreds, createRequestHandler());
  attachWebSocketServer(httpsServer);
  serverState.httpsEnabled = true;
}

httpServer.listen(PORT, '0.0.0.0', () => {
  printBanner();
});

if (httpsServer) {
  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    // Banner printed after HTTP listener starts; show HTTPS readiness line if ready after
  });
}

function printBanner() {
  console.log('');
  console.log('  StageBeam Projector Casting Server Ready');
  console.log('  ---------------------------------------');
  console.log(`  Projector PC (this PC): http://localhost:${PORT}/projector`);
  if (serverState.httpsEnabled) {
    console.log(`  Projector PC (HTTPS)  : https://localhost:${HTTPS_PORT}/projector`);
  }
  if (lanIps.length > 0) {
    console.log('');
    console.log('  Control PC (far away on same Wi-Fi / LAN):');
    for (const ip of lanIps) {
      if (serverState.httpsEnabled) {
        console.log(`    -> https://${ip}:${HTTPS_PORT}/send   (recommended - allows screen share)`);
      } else {
        console.log(`    -> http://${ip}:${PORT}/send`);
      }
    }
    if (serverState.httpsEnabled) {
      console.log('');
      console.log('  Note: First time opening the HTTPS link on another PC, click');
      console.log('        "Advanced" -> "Proceed" to trust the local certificate.');
    }
  } else {
    console.log('  (No LAN IP detected - connect to Wi-Fi or hotspot to share across PCs.)');
  }
  console.log('');
}

function shutdown() {
  clearInterval(heartbeatTimer);
  for (const client of clients) {
    client.close(1001);
  }
  httpServer.close(() => {
    if (httpsServer) {
      httpsServer.close(() => process.exit(0));
    } else {
      process.exit(0);
    }
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
