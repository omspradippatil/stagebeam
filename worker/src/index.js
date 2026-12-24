'use strict';

/**
 * StageBeam Hybrid Signaling + Binary Frame Relay Worker
 *
 * Uses one Cloudflare Durable Object per 6-digit room code (or global room allocator).
 * - Pairing happens 100% over WSS port 443 (works through strict firewalls/hotspots/VPNs).
 * - Relays WebRTC SDP/ICE messages for the Fast Path (direct P2P).
 * - Relays binary WebP/JPEG screen frames for the Hybrid Fallback Path when UDP/P2P is blocked.
 * - Zero video storage, zero logging, pure ephemeral in-memory routing.
 */

const ALLOWED_ORIGINS = [
  'https://stagebeam-mu.vercel.app',
  'http://localhost:3000',
  'https://localhost:3443',
];

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // Allow Vercel preview deployments for this project
  if (/^https:\/\/stagebeam[a-z0-9-]*\.vercel\.app$/i.test(origin)) return true;
  return false;
}

function corsHeaders(origin) {
  const allow = isAllowedOrigin(origin) && origin ? origin : 'https://stagebeam-mu.vercel.app';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\D/g, '').slice(0, 6);
}

function randomSixDigitCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/health') {
      return new Response(
        JSON.stringify({ ok: true, service: 'stagebeam-relay', timestamp: new Date().toISOString() }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
        }
      );
    }

    if (url.pathname !== '/ws') {
      return new Response('Not Found', { status: 404, headers: corsHeaders(origin) });
    }

    if (!isAllowedOrigin(origin)) {
      return new Response('Forbidden origin', { status: 403 });
    }

    const upgrade = request.headers.get('Upgrade') || '';
    if (upgrade.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const rawCode = normalizeCode(url.searchParams.get('code') || '');
    const role = url.searchParams.get('role') === 'sender' ? 'sender' : 'projector';
    const takeover = url.searchParams.get('takeover') === '1';

    let code = rawCode;
    if (role === 'projector' && code.length !== 6) {
      code = randomSixDigitCode();
    }

    if (code.length !== 6) {
      return new Response(JSON.stringify({ error: 'Invalid 6-digit code' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const id = env.ROOMS.idFromName(code);
    const stub = env.ROOMS.get(id);
    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set('code', code);
    forwardUrl.searchParams.set('role', role);
    if (takeover) forwardUrl.searchParams.set('takeover', '1');

    return stub.fetch(new Request(forwardUrl.toString(), request));
  },
};

export class StageBeamRoom {
  constructor(state) {
    this.state = state;
    this.projector = null;
    this.sender = null;
    this.code = '';
    this.sharing = false;
    this.blanked = false;
    this.transport = 'auto';
  }

  sendJson(ws, obj) {
    if (!ws) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      // Closed socket cleaned up by close handler
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = normalizeCode(url.searchParams.get('code') || '');
    const role = url.searchParams.get('role') === 'sender' ? 'sender' : 'projector';
    const takeover = url.searchParams.get('takeover') === '1';

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    if (role === 'projector') {
      // Replace any stale previous projector socket on the same code
      if (this.projector && this.projector !== server) {
        try {
          this.sendJson(this.projector, { type: 'replaced', message: 'Another projector tab opened this code.' });
          this.projector.close(1000, 'replaced');
        } catch {}
      }
      this.code = code;
      this.projector = server;
      this.sharing = false;
      this.blanked = false;
      this.sendJson(server, { type: 'room-created', code });
      // If sender was already waiting, notify both
      if (this.sender) {
        this.sendJson(this.sender, { type: 'joined', code });
        this.sendJson(server, { type: 'sender-joined', code });
      }
    } else {
      // Sender joining room
      if (!this.projector) {
        this.sendJson(server, {
          type: 'join-error',
          code,
          message: 'No projector found for that code. Check the screen and keep the Projector page open.',
        });
        try { server.close(1000, 'no-projector'); } catch {}
        return new Response(null, { status: 101, webSocket: client });
      }

      if (this.sender && this.sender !== server && !takeover) {
        this.sendJson(server, {
          type: 'join-error',
          code,
          inUse: true,
          message: 'Another control PC is already connected to this projector.',
        });
        try { server.close(1000, 'in-use'); } catch {}
        return new Response(null, { status: 101, webSocket: client });
      }

      if (this.sender && this.sender !== server) {
        try {
          this.sendJson(this.sender, { type: 'replaced', message: 'Another control PC took over this projector.' });
          this.sender.close(1000, 'replaced');
        } catch {}
      }

      this.sender = server;
      this.sharing = false;
      this.blanked = false;
      this.sendJson(server, { type: 'joined', code: this.code || code });
      this.sendJson(this.projector, { type: 'sender-joined', code: this.code || code });
    }

    server.addEventListener('message', (event) => {
      // Fast-path binary frame relay (sender -> projector) for firewall-safe Hybrid Relay mode
      if (typeof event.data !== 'string') {
        if (role === 'sender' && this.sender === server && this.projector) {
          try {
            this.projector.send(event.data);
          } catch {}
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'ping':
          this.sendJson(server, { type: 'pong' });
          break;

        case 'signal': {
          const target = role === 'sender' ? this.projector : this.sender;
          if (target) {
            this.sendJson(target, { type: 'signal', from: role, data: msg.data });
          }
          break;
        }

        case 'share-state':
          if (role !== 'sender' || this.sender !== server) return;
          this.sharing = Boolean(msg.sharing);
          if (!this.sharing) this.blanked = false;
          if (typeof msg.transport === 'string') this.transport = msg.transport;
          this.sendJson(this.projector, {
            type: 'share-state',
            sharing: this.sharing,
            label: typeof msg.label === 'string' ? msg.label.slice(0, 80) : '',
            blanked: this.blanked,
            transport: this.transport,
            playoutDelaySec: typeof msg.playoutDelaySec === 'number' ? msg.playoutDelaySec : undefined,
          });
          break;

        case 'transport-mode':
          if (role !== 'sender' || this.sender !== server) return;
          this.transport = msg.transport === 'relay' ? 'relay' : 'p2p';
          this.sendJson(this.projector, {
            type: 'transport-mode',
            transport: this.transport,
          });
          break;

        case 'relay-ack':
          // Backpressure ack from projector to sender so relay frames never pile up
          if (role === 'projector' && this.projector === server && this.sender) {
            this.sendJson(this.sender, { type: 'relay-ack', seq: msg.seq });
          }
          break;

        case 'relay-keyframe':
          if (role === 'projector' && this.projector === server && this.sender) {
            this.sendJson(this.sender, { type: 'relay-keyframe' });
          }
          break;

        case 'relay-codec':
          if (role === 'sender' && this.sender === server && this.projector) {
            this.sendJson(this.projector, {
              type: 'relay-codec',
              codec: msg.codec,
              width: msg.width,
              height: msg.height,
              description: msg.description || null,
            });
          }
          break;

        case 'quality-profile':
          if (role !== 'sender' || this.sender !== server) return;
          this.sendJson(this.projector, {
            type: 'quality-profile',
            preset: msg.preset,
            playoutDelaySec: msg.playoutDelaySec,
          });
          break;

        case 'blank-state':
          if (role !== 'sender' || this.sender !== server) return;
          this.blanked = Boolean(msg.blanked);
          this.sendJson(this.projector, { type: 'blank-state', blanked: this.blanked });
          break;

        case 'kick-sender':
          if (role !== 'projector' || this.projector !== server) return;
          if (this.sender) {
            const old = this.sender;
            this.sender = null;
            this.sharing = false;
            this.blanked = false;
            this.sendJson(old, { type: 'peer-left', role: 'projector', reason: 'code-refreshed' });
            try { old.close(1000, 'kicked'); } catch {}
          }
          break;

        case 'request-disconnect':
          if (role === 'sender' && this.sender === server) {
            this.sender = null;
            this.sharing = false;
            this.blanked = false;
            this.sendJson(this.projector, { type: 'peer-left', role: 'sender', reason: 'user-disconnect' });
          }
          try { server.close(1000, 'disconnect'); } catch {}
          break;

        default:
          break;
      }
    });

    const handleClose = () => {
      if (role === 'projector' && this.projector === server) {
        this.projector = null;
        this.sharing = false;
        this.blanked = false;
        if (this.sender) {
          this.sendJson(this.sender, { type: 'peer-left', role: 'projector', reason: 'connection-closed' });
        }
      } else if (role === 'sender' && this.sender === server) {
        this.sender = null;
        this.sharing = false;
        this.blanked = false;
        if (this.projector) {
          this.sendJson(this.projector, { type: 'peer-left', role: 'sender', reason: 'connection-closed' });
        }
      }
    };

    server.addEventListener('close', handleClose);
    server.addEventListener('error', handleClose);

    return new Response(null, { status: 101, webSocket: client });
  }
}
