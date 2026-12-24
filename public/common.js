(() => {
  'use strict';

  const PEER_PREFIX = 'stagebeam-v2-';
  const DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  // Video quality presets (Full native resolution default — safe high ceilings, never downscales)
  const QUALITY_PRESETS = {
    full: {
      label: 'Full Quality',
      nativeResolution: true,
      width: null,
      height: null,
      frameRate: 30,
      maxBitrate: 12_000_000,
      contentHint: 'detail',
      degradationPreference: 'maintain-resolution',
      playoutDelaySec: 0.2,
    },
    ultra: {
      label: 'Full Ultra 60',
      nativeResolution: true,
      width: null,
      height: null,
      frameRate: 60,
      maxBitrate: 20_000_000,
      contentHint: 'motion',
      degradationPreference: 'maintain-resolution',
      playoutDelaySec: 0.16,
    },
    balanced: {
      label: 'Balanced 1080p',
      nativeResolution: false,
      width: 1920,
      height: 1080,
      frameRate: 30,
      maxBitrate: 6_000_000,
      contentHint: 'detail',
      degradationPreference: 'maintain-resolution',
      playoutDelaySec: 0.15,
    },
    sharp: {
      label: 'Sharp Text',
      nativeResolution: false,
      width: 1920,
      height: 1080,
      frameRate: 15,
      maxBitrate: 3_500_000,
      contentHint: 'detail',
      degradationPreference: 'maintain-resolution',
      playoutDelaySec: 0.25,
    },
  };

  async function fetchServerInfo() {
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error('info status ' + res.status);
      return await res.json();
    } catch {
      return {
        mode: 'cloud-peerjs',
        httpsEnabled: location.protocol === 'https:',
        signalingHost: '0.peerjs.com',
        signalingPort: 443,
        signalingPath: '/',
        iceServers: DEFAULT_ICE_SERVERS,
        lanIps: [],
      };
    }
  }

  function buildRtcConfig(info) {
    const iceServers =
      info && Array.isArray(info.iceServers) && info.iceServers.length > 0
        ? [...info.iceServers]
        : [...DEFAULT_ICE_SERVERS];

    // Keep PeerJS built-in TURN relays when no custom TURN env vars are configured
    const hasTurn = iceServers.some((s) => {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
      return urls.some((u) => typeof u === 'string' && u.toLowerCase().startsWith('turn'));
    });
    if (!hasTurn && (!info || info.mode !== 'local-ws')) {
      iceServers.push({
        urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'],
        username: 'peerjs',
        credential: 'peerjsp',
      });
    }

    // Do NOT set iceCandidatePoolSize / bundlePolicy / rtcpMuxPolicy — they stall
    // PeerJS's secondary MediaConnection ICE checks in Chromium.
    return { iceServers };
  }

  function generateSixDigitCode() {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const arr = new Uint32Array(1);
      window.crypto.getRandomValues(arr);
      return String(100000 + (arr[0] % 900000));
    }
    return String(100000 + Math.floor(Math.random() * 900000));
  }

  /**
   * Prefer hardware-friendly sharp codecs (H264 / VP9 / AV1) over VP8
   * to dramatically reduce lag and preserve fine text clarity.
   */
  function preferHighQualityVideoCodec(pc) {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') {
      return;
    }
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

    const preferenceOrder = ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'];
    const rank = (codec) => {
      const mime = (codec.mimeType || '').toLowerCase();
      const idx = preferenceOrder.indexOf(mime);
      if (idx === -1) return 99;
      // Within H264, prefer High/Constrained High profile for crisp screen text
      if (mime === 'video/h264' && /profile-level-id=64|profile-level-id=42e0/i.test(codec.sdpFmtpLine || '')) {
        return idx - 0.5;
      }
      return idx;
    };

    const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
    pc.getTransceivers().forEach((transceiver) => {
      const isVideo =
        (transceiver.sender && transceiver.sender.track && transceiver.sender.track.kind === 'video') ||
        (transceiver.receiver && transceiver.receiver.track && transceiver.receiver.track.kind === 'video');
      if (isVideo && typeof transceiver.setCodecPreferences === 'function') {
        try {
          transceiver.setCodecPreferences(sorted);
        } catch {
          // Ignore unsupported codec preference errors
        }
      }
    });
  }

  /**
   * Safe standards-compliant SDP bandwidth ceiling inside m=video only.
   * Never mutates a=fmtp lines so WebRTC negotiation cannot fail across codecs/browsers.
   */
  function enhanceVideoSdp(sdp, preset) {
    if (!sdp || !preset) return sdp;
    const maxKbps = Math.max(1000, Math.round((preset.maxBitrate || 12_000_000) / 1000));
    const lines = sdp.split('\r\n');
    const out = [];
    let inVideoSection = false;
    let addedBandwidth = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('m=video')) {
        inVideoSection = true;
        addedBandwidth = false;
        out.push(line);
        continue;
      }
      if (line.startsWith('m=') && !line.startsWith('m=video')) {
        inVideoSection = false;
      }
      if (inVideoSection && line.startsWith('b=AS:')) {
        out.push(`b=AS:${maxKbps}`);
        addedBandwidth = true;
        continue;
      }
      if (inVideoSection && line.startsWith('c=IN ') && !addedBandwidth) {
        out.push(line);
        out.push(`b=AS:${maxKbps}`);
        addedBandwidth = true;
        continue;
      }
      out.push(line);
    }

    return out.join('\r\n');
  }

  function setupMobileNav() {
    const toggle = document.getElementById('navToggle');
    const drawer = document.getElementById('mobileNav');
    if (!toggle || !drawer) return;

    const closeDrawer = () => {
      toggle.setAttribute('aria-expanded', 'false');
      drawer.classList.remove('is-open');
    };

    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!open));
      drawer.classList.toggle('is-open', !open);
    });

    drawer.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', closeDrawer);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeDrawer();
    });
  }

  function fillCopyrightYear() {
    document.querySelectorAll('[data-year]').forEach((el) => {
      el.textContent = String(new Date().getFullYear());
    });
  }

  function initChrome() {
    setupMobileNav();
    fillCopyrightYear();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChrome);
  } else {
    initChrome();
  }

  window.StageBeam = {
    PEER_PREFIX,
    ICE_SERVERS: DEFAULT_ICE_SERVERS,
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    generateSixDigitCode,
    preferHighQualityVideoCodec,
    enhanceVideoSdp,
  };
})();
