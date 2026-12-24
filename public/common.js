(() => {
  'use strict';

  const DEFAULT_RELAY_WS_URL = 'wss://stagebeam-relay.omspradippatil.workers.dev/ws';
  const DEFAULT_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  // Video quality presets (Full native resolution default — tuned for smooth FPS + crisp clarity)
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
      playoutDelaySec: 0.12,
      relayFps: 18,
      relayMaxWidth: 1920,
      relayMime: 'image/jpeg',
      relayQuality: 0.84,
      relaySkipStatic: false,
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
      playoutDelaySec: 0.08,
      relayFps: 24,
      relayMaxWidth: 1600,
      relayMime: 'image/jpeg',
      relayQuality: 0.78,
      relaySkipStatic: false,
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
      playoutDelaySec: 0.1,
      relayFps: 20,
      relayMaxWidth: 1440,
      relayMime: 'image/jpeg',
      relayQuality: 0.76,
      relaySkipStatic: false,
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
      playoutDelaySec: 0.2,
      relayFps: 6,
      relayMaxWidth: 1920,
      relayMime: 'image/webp',
      relayQuality: 0.9,
      relaySkipStatic: true,
    },
  };

  async function fetchServerInfo() {
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error('info status ' + res.status);
      return await res.json();
    } catch {
      return {
        mode: 'hybrid-ws',
        httpsEnabled: location.protocol === 'https:',
        relayWsUrl: DEFAULT_RELAY_WS_URL,
        iceServers: DEFAULT_ICE_SERVERS,
      };
    }
  }

  function buildRtcConfig(info) {
    const iceServers =
      info && Array.isArray(info.iceServers) && info.iceServers.length > 0
        ? [...info.iceServers]
        : [...DEFAULT_ICE_SERVERS];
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

  function preferHighQualityVideoCodec(pc) {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') {
      return;
    }
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

    const order = ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'];
    const rank = (codec) => {
      const mime = (codec.mimeType || '').toLowerCase();
      const idx = order.indexOf(mime);
      if (idx === -1) return 99;
      if (mime === 'video/h264' && /profile-level-id=64|profile-level-id=42e0/i.test(codec.sdpFmtpLine || '')) {
        return idx - 0.5;
      }
      return idx;
    };
    const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));

    pc.getTransceivers().forEach((t) => {
      const isVideo =
        (t.sender && t.sender.track && t.sender.track.kind === 'video') ||
        (t.receiver && t.receiver.track && t.receiver.track.kind === 'video');
      if (isVideo && typeof t.setCodecPreferences === 'function') {
        try {
          t.setCodecPreferences(sorted);
        } catch {}
      }
    });
  }

  function buildWsUrl(info, role, code, takeover) {
    const base = (info && info.relayWsUrl) || DEFAULT_RELAY_WS_URL;
    const params = new URLSearchParams({ role });
    if (code) params.set('code', code);
    if (takeover) params.set('takeover', '1');
    return `${base}?${params.toString()}`;
  }

  // Binary WebCodecs relay frame: [4B 'SBV1'][1B key][3B pad][8B float64 ts][chunk bytes]
  const WEBCODECS_MAGIC = [0x53, 0x42, 0x56, 0x31];
  const WEBCODECS_HEADER_BYTES = 16;

  function encodeWebCodecsPacket(isKey, timestampUs, chunkBytes) {
    const out = new Uint8Array(WEBCODECS_HEADER_BYTES + chunkBytes.length);
    out[0] = WEBCODECS_MAGIC[0];
    out[1] = WEBCODECS_MAGIC[1];
    out[2] = WEBCODECS_MAGIC[2];
    out[3] = WEBCODECS_MAGIC[3];
    out[4] = isKey ? 1 : 0;
    const view = new DataView(out.buffer);
    view.setFloat64(8, timestampUs, true);
    out.set(chunkBytes, WEBCODECS_HEADER_BYTES);
    return out;
  }

  function isWebCodecsPacket(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength <= WEBCODECS_HEADER_BYTES) return false;
    const u8 = new Uint8Array(arrayBuffer, 0, 4);
    return (
      u8[0] === WEBCODECS_MAGIC[0] &&
      u8[1] === WEBCODECS_MAGIC[1] &&
      u8[2] === WEBCODECS_MAGIC[2] &&
      u8[3] === WEBCODECS_MAGIC[3]
    );
  }

  function decodeWebCodecsPacket(arrayBuffer) {
    if (!isWebCodecsPacket(arrayBuffer)) return null;
    const u8 = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);
    return {
      isKey: u8[4] === 1,
      timestamp: view.getFloat64(8, true),
      data: arrayBuffer.slice(WEBCODECS_HEADER_BYTES),
    };
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // Legacy JPEG/WebP binary relay frame codec: [4B uint32 seq][2B uint16 width][2B uint16 height][image bytes...]
  const RELAY_HEADER_BYTES = 8;

  function encodeRelayFrame(seq, width, height, imageBytes) {
    const out = new Uint8Array(RELAY_HEADER_BYTES + imageBytes.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, seq >>> 0, true);
    view.setUint16(4, Math.min(65535, width), true);
    view.setUint16(6, Math.min(65535, height), true);
    out.set(imageBytes, RELAY_HEADER_BYTES);
    return out;
  }

  function decodeRelayFrame(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength <= RELAY_HEADER_BYTES) return null;
    const view = new DataView(arrayBuffer);
    return {
      seq: view.getUint32(0, true),
      width: view.getUint16(4, true),
      height: view.getUint16(6, true),
      payload: arrayBuffer.slice(RELAY_HEADER_BYTES),
    };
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

    drawer.querySelectorAll('a').forEach((link) => link.addEventListener('click', closeDrawer));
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
    DEFAULT_RELAY_WS_URL,
    ICE_SERVERS: DEFAULT_ICE_SERVERS,
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    buildWsUrl,
    generateSixDigitCode,
    preferHighQualityVideoCodec,
    encodeRelayFrame,
    decodeRelayFrame,
    encodeWebCodecsPacket,
    decodeWebCodecsPacket,
    isWebCodecsPacket,
    bytesToBase64,
    base64ToBytes,
  };
})();
