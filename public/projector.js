(() => {
  'use strict';

  const {
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    buildWsUrl,
    generateSixDigitCode,
    decodeRelayFrame,
    isWebCodecsPacket,
    decodeWebCodecsPacket,
    base64ToBytes,
  } = window.StageBeam;

  // DOM
  const stage = document.getElementById('stage');
  const remoteVideo = document.getElementById('remoteVideo');
  const relayCanvas = document.getElementById('relayCanvas');
  const relayCtx =
    relayCanvas.getContext('2d', { alpha: false, desynchronized: true }) ||
    relayCanvas.getContext('2d', { alpha: false });
  const blankCurtain = document.getElementById('blankCurtain');
  const standbyScreen = document.getElementById('standbyScreen');

  const statusPill = document.getElementById('statusPill');
  const statusText = document.getElementById('statusText');
  const codeDisplay = document.getElementById('codeDisplay');
  const codePart1 = document.getElementById('codePart1');
  const codePart2 = document.getElementById('codePart2');
  const connectUrlValue = document.getElementById('connectUrlValue');
  const qrBox = document.getElementById('qrBox');
  const pairingPulse = document.getElementById('pairingPulse');
  const pairingNoteText = document.getElementById('pairingNoteText');

  const copyCodeBtn = document.getElementById('copyCodeBtn');
  const copyUrlBtn = document.getElementById('copyUrlBtn');
  const refreshCodeBtn = document.getElementById('refreshCodeBtn');
  const standbyFullscreenBtn = document.getElementById('standbyFullscreenBtn');
  const standbyFullscreenLabel = document.getElementById('standbyFullscreenLabel');

  const fsToast = document.getElementById('fsToast');
  const fsToastBtn = document.getElementById('fsToastBtn');

  const projectorHud = document.getElementById('projectorHud');
  const hudCode = document.getElementById('hudCode');
  const hudRes = document.getElementById('hudRes');
  const hudFitBtn = document.getElementById('hudFitBtn');
  const hudFitLabel = document.getElementById('hudFitLabel');
  const hudFullscreenBtn = document.getElementById('hudFullscreenBtn');
  const hudFullscreenLabel = document.getElementById('hudFullscreenLabel');
  const hudDisconnectBtn = document.getElementById('hudDisconnectBtn');
  const toastEl = document.getElementById('toast');

  // State
  let serverInfo = null;
  let rtcConfig = null;
  let ws = null;
  let reconnectTimer = null;
  let pingTimer = null;
  let currentCode = '';
  let baseShareUrl = '';
  let pc = null;
  let pendingCandidates = [];
  let senderConnected = false;
  let isLive = false;
  let activeTransport = 'p2p'; // 'p2p' | 'relay'
  let isBlanked = false;
  let fitCover = false;
  let activePlayoutDelay = QUALITY_PRESETS.full.playoutDelaySec;
  let hudHideTimer = null;
  let toastTimer = null;
  let wakeLock = null;
  let intentionalClose = false;
  let relayDecoding = false;
  let videoDecoder = null;
  let decoderNeedsKey = true;
  let decoderCodecLabel = 'H264';

  // ---------------------------------------------------------------------------
  // UI & Utilities
  // ---------------------------------------------------------------------------

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2600);
  }

  function setStatus(kind, text) {
    statusPill.className = 'status-pill';
    if (kind) statusPill.classList.add(`is-${kind}`);
    statusText.textContent = text;
  }

  function getFullShareUrl(code) {
    if (!baseShareUrl) baseShareUrl = `${location.origin}/send`;
    return code && code.length === 6 ? `${baseShareUrl}?code=${code}` : baseShareUrl;
  }

  function renderQr(url) {
    if (!qrBox || typeof window.qrcode !== 'function' || !url) return;
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      qrBox.innerHTML = qr.createSvgTag({ scalable: true, margin: 0 });
    } catch {
      qrBox.textContent = '';
    }
  }

  function renderCode(code) {
    currentCode = code;
    if (code && code.length === 6) {
      codePart1.textContent = code.slice(0, 3);
      codePart2.textContent = code.slice(3);
      hudCode.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
      renderQr(getFullShareUrl(code));
    } else {
      codePart1.textContent = '---';
      codePart2.textContent = '---';
      hudCode.textContent = '------';
    }
  }

  async function copyText(text, label) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label} copied`);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(`${label} copied`);
      } catch {
        showToast(`Could not copy ${label.toLowerCase()}`);
      }
      ta.remove();
    }
  }

  function computeBaseShareUrl() {
    return `${location.origin}/send`;
  }

  // ---------------------------------------------------------------------------
  // Fullscreen, Wake Lock & Auto-Hiding HUD
  // ---------------------------------------------------------------------------

  function isFullscreen() {
    return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
  }

  async function toggleFullscreen(forceEnter = false) {
    try {
      if (isFullscreen()) {
        if (!forceEnter) {
          if (document.exitFullscreen) await document.exitFullscreen();
          else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        }
      } else {
        if (stage.requestFullscreen) await stage.requestFullscreen();
        else if (stage.webkitRequestFullscreen) stage.webkitRequestFullscreen();
      }
    } catch {
      showToast('Press F11 to enter fullscreen');
    }
  }

  function updateFullscreenUI() {
    const active = isFullscreen();
    standbyFullscreenLabel.textContent = active ? 'Exit Fullscreen' : 'Fullscreen';
    hudFullscreenLabel.textContent = active ? 'Exit' : 'Fullscreen';
    if (active) {
      fsToast.classList.add('is-hidden');
    } else if (isLive) {
      fsToast.classList.remove('is-hidden');
    }
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      if (wakeLock) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch {}
  }

  function revealHudTemporarily() {
    if (!isLive) {
      stage.classList.remove('hide-cursor');
      projectorHud.classList.remove('is-visible');
      clearTimeout(hudHideTimer);
      return;
    }
    stage.classList.remove('hide-cursor');
    projectorHud.classList.add('is-visible');
    clearTimeout(hudHideTimer);
    hudHideTimer = setTimeout(() => {
      if (isLive) {
        projectorHud.classList.remove('is-visible');
        stage.classList.add('hide-cursor');
      }
    }, 2500);
  }

  function updateLiveView(active, transport = activeTransport) {
    isLive = active;
    activeTransport = transport;
    if (active) {
      standbyScreen.classList.add('is-hidden');
      remoteVideo.classList.toggle('is-visible', transport === 'p2p');
      relayCanvas.classList.toggle('is-visible', transport === 'relay');
      fsToast.classList.toggle('is-hidden', isFullscreen());
      revealHudTemporarily();
    } else {
      isBlanked = false;
      blankCurtain.classList.remove('is-visible');
      remoteVideo.classList.remove('is-visible');
      relayCanvas.classList.remove('is-visible');
      remoteVideo.srcObject = null;
      standbyScreen.classList.remove('is-hidden');
      fsToast.classList.add('is-hidden');
      projectorHud.classList.remove('is-visible');
      stage.classList.remove('hide-cursor');
      clearTimeout(hudHideTimer);
      hudRes.textContent = 'Live';
    }
  }

  function updateBlankState(blanked) {
    isBlanked = Boolean(blanked);
    blankCurtain.classList.toggle('is-visible', isLive && isBlanked);
  }

  function updateResolutionLabel(w, h, suffix) {
    const width = w || remoteVideo.videoWidth || relayCanvas.width;
    const height = h || remoteVideo.videoHeight || relayCanvas.height;
    if (width && height) {
      const modeLabel = suffix || (activeTransport === 'relay' ? 'Relay' : 'P2P');
      hudRes.textContent = `${width}×${height} · ${modeLabel}`;
    } else {
      hudRes.textContent = 'Live';
    }
  }

  function sendJson(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  // ---------------------------------------------------------------------------
  // WebCodecs 30-60fps H.264/VP9/VP8 Relay Decoder
  // ---------------------------------------------------------------------------

  function closeVideoDecoder() {
    decoderNeedsKey = true;
    if (videoDecoder) {
      try {
        if (videoDecoder.state !== 'closed') videoDecoder.close();
      } catch {}
      videoDecoder = null;
    }
  }

  function configureVideoDecoder(msg) {
    if (typeof VideoDecoder === 'undefined' || !msg || !msg.codec) return;
    closeVideoDecoder();

    decoderCodecLabel = msg.codec.startsWith('avc1')
      ? 'H264'
      : msg.codec.startsWith('vp09')
        ? 'VP9'
        : msg.codec.toUpperCase();

    try {
      videoDecoder = new VideoDecoder({
        output: (videoFrame) => {
          try {
            const w = videoFrame.displayWidth || videoFrame.codedWidth;
            const h = videoFrame.displayHeight || videoFrame.codedHeight;
            if (w && h && (relayCanvas.width !== w || relayCanvas.height !== h)) {
              relayCanvas.width = w;
              relayCanvas.height = h;
            }
            relayCtx.drawImage(videoFrame, 0, 0);
            if (!isLive || activeTransport !== 'relay' || !relayCanvas.classList.contains('is-visible')) {
              setStatus('live', 'Receiving (Cloud Relay)');
              updateLiveView(true, 'relay');
            }
            updateResolutionLabel(relayCanvas.width, relayCanvas.height, `${decoderCodecLabel} Relay`);
          } finally {
            videoFrame.close();
          }
        },
        error: (err) => {
          console.error('[StageBeam] VideoDecoder error:', err);
          decoderNeedsKey = true;
          sendJson({ type: 'relay-keyframe' });
        },
      });

      const cfg = {
        codec: msg.codec,
        optimizeForLatency: true,
      };
      if (msg.description) {
        cfg.description = base64ToBytes(msg.description);
      }
      videoDecoder.configure(cfg);
      decoderNeedsKey = true;
      // Request an immediate keyframe so video paints instantaneously
      sendJson({ type: 'relay-keyframe' });
    } catch (err) {
      console.error('[StageBeam] VideoDecoder configure error:', err);
      closeVideoDecoder();
    }
  }

  function handleWebCodecsChunk(ab) {
    const pkt = decodeWebCodecsPacket(ab);
    if (!pkt) return;
    if (!videoDecoder || videoDecoder.state !== 'configured') {
      sendJson({ type: 'relay-keyframe' });
      return;
    }
    if (decoderNeedsKey) {
      if (!pkt.isKey) {
        sendJson({ type: 'relay-keyframe' });
        return;
      }
      decoderNeedsKey = false;
    }
    try {
      videoDecoder.decode(
        new EncodedVideoChunk({
          type: pkt.isKey ? 'key' : 'delta',
          timestamp: pkt.timestamp,
          data: pkt.data,
        })
      );
    } catch {
      decoderNeedsKey = true;
      sendJson({ type: 'relay-keyframe' });
    }
  }

  // ---------------------------------------------------------------------------
  // Relay Binary Frame Router (WebCodecs H.264/VP9/VP8 + JPEG/WebP Fallback)
  // ---------------------------------------------------------------------------

  function detectImageMime(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    if (u8.length >= 4 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) {
      return 'image/webp';
    }
    if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
      return 'image/jpeg';
    }
    if (u8.length >= 4 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
      return 'image/png';
    }
    return 'image/jpeg';
  }

  async function handleBinaryRelayFrame(data) {
    const ab = data instanceof Blob ? await data.arrayBuffer() : data;
    if (isWebCodecsPacket(ab)) {
      handleWebCodecsChunk(ab);
      return;
    }

    const frame = decodeRelayFrame(ab);
    if (!frame) return;

    if (relayDecoding) {
      sendJson({ type: 'relay-ack', seq: frame.seq });
      return;
    }

    relayDecoding = true;
    let acked = false;
    try {
      const mime = detectImageMime(frame.payload);
      const blob = new Blob([frame.payload], { type: mime });
      const bitmap = await createImageBitmap(blob);

      // Ack right after decode completes so the sender overlaps the next frame's encode + RTT!
      sendJson({ type: 'relay-ack', seq: frame.seq });
      acked = true;

      if (relayCanvas.width !== bitmap.width || relayCanvas.height !== bitmap.height) {
        relayCanvas.width = bitmap.width;
        relayCanvas.height = bitmap.height;
      }
      relayCtx.drawImage(bitmap, 0, 0);
      bitmap.close();

      // Only reveal relay canvas AFTER real pixels have been painted!
      if (!isLive || activeTransport !== 'relay' || !relayCanvas.classList.contains('is-visible')) {
        setStatus('live', 'Receiving (Cloud Relay)');
        updateLiveView(true, 'relay');
      }
      updateResolutionLabel(relayCanvas.width, relayCanvas.height, 'Relay');
    } catch (err) {
      console.error('[StageBeam] Relay decode error:', err);
    } finally {
      relayDecoding = false;
      if (!acked) sendJson({ type: 'relay-ack', seq: frame.seq });
    }
  }

  // ---------------------------------------------------------------------------
  // WebRTC P2P Fast Path Receiver
  // ---------------------------------------------------------------------------

  function applyReceiverPlayoutDelay(pcObj, delaySec) {
    if (!pcObj || typeof pcObj.getReceivers !== 'function') return;
    const sec = typeof delaySec === 'number' ? delaySec : activePlayoutDelay;
    pcObj.getReceivers().forEach((receiver) => {
      if (receiver.track && receiver.track.kind === 'video') {
        try {
          if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = sec;
          if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = Math.round(sec * 1000);
        } catch {}
      }
    });
  }

  function closePeerConnection({ keepRelay = false } = {}) {
    pendingCandidates = [];
    if (pc) {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch {}
      pc = null;
    }
    if (!keepRelay && activeTransport === 'p2p') {
      updateLiveView(false);
    }
  }

  function createPeerConnection() {
    closePeerConnection({ keepRelay: true });
    pc = new RTCPeerConnection(rtcConfig);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendJson({ type: 'signal', data: { type: 'ice', candidate: event.candidate } });
      }
    };

    pc.ontrack = (event) => {
      if (event.track.kind !== 'video') return;
      const stream = event.streams && event.streams[0]
        ? new MediaStream(event.streams[0].getVideoTracks())
        : new MediaStream([event.track]);

      remoteVideo.srcObject = stream;
      remoteVideo.muted = true;
      applyReceiverPlayoutDelay(pc, activePlayoutDelay);

      // Show standby note until real decoded video frames arrive (prevents black screen flash!)
      pairingNoteText.textContent = 'Control PC started sharing — loading video stream…';
      setStatus('waiting', 'Connecting stream…');

      const revealWhenReady = () => {
        if (remoteVideo.videoWidth > 0 && remoteVideo.videoHeight > 0 && activeTransport === 'p2p') {
          setStatus('live', 'Receiving (Direct P2P)');
          updateLiveView(true, 'p2p');
          updateResolutionLabel(remoteVideo.videoWidth, remoteVideo.videoHeight, 'P2P');
        }
      };
      remoteVideo.addEventListener('loadeddata', revealWhenReady, { once: true });
      remoteVideo.addEventListener('playing', revealWhenReady, { once: true });
      remoteVideo.play().catch(() => {});

      event.track.addEventListener('ended', () => {
        if (activeTransport === 'p2p') {
          updateLiveView(false);
          if (senderConnected) {
            setStatus('connected', 'Control PC paired');
            pairingNoteText.textContent = 'Control PC connected — waiting for screen share…';
          }
        }
      });
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') {
        applyReceiverPlayoutDelay(pc, activePlayoutDelay);
        updateResolutionLabel(remoteVideo.videoWidth, remoteVideo.videoHeight, 'P2P');
      } else if (pc.connectionState === 'disconnected') {
        if (activeTransport === 'p2p') hudRes.textContent = 'Reconnecting…';
      }
    };

    return pc;
  }

  async function handleWebRtcSignal(data) {
    if (!data || !data.type) return;
    if (data.type === 'offer') {
      const peerConn = createPeerConnection();
      await peerConn.setRemoteDescription(new RTCSessionDescription(data.sdp));
      while (pendingCandidates.length > 0) {
        try { await peerConn.addIceCandidate(pendingCandidates.shift()); } catch {}
      }
      const answer = await peerConn.createAnswer();
      await peerConn.setLocalDescription(answer);
      sendJson({ type: 'signal', data: { type: 'answer', sdp: peerConn.localDescription } });
    } else if (data.type === 'ice' && data.candidate) {
      if (pc && pc.remoteDescription) {
        try { await pc.addIceCandidate(data.candidate); } catch {}
      } else {
        pendingCandidates.push(data.candidate);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Hybrid WSS Signaling Connection (Cloudflare Durable Object or Local server.js)
  // ---------------------------------------------------------------------------

  function connectSignaling(preferredCode) {
    clearTimeout(reconnectTimer);
    clearInterval(pingTimer);
    intentionalClose = false;

    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }

    const codeToUse =
      preferredCode && preferredCode.length === 6
        ? preferredCode
        : currentCode && currentCode.length === 6
          ? currentCode
          : generateSixDigitCode();

    const url = buildWsUrl(serverInfo, 'projector', codeToUse, false);
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      setStatus('waiting', 'Ready to pair');
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendJson({ type: 'ping' });
        }
      }, 20000);
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') {
        handleBinaryRelayFrame(event.data);
        return;
      }

      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      switch (msg.type) {
        case 'room-created':
          renderCode(msg.code);
          senderConnected = false;
          closePeerConnection();
          updateLiveView(false);
          pairingPulse.classList.remove('is-connected');
          pairingNoteText.textContent = 'Waiting for a Control PC to enter this code…';
          setStatus('waiting', 'Waiting for Control PC');
          break;

        case 'sender-joined':
          if (!senderConnected) showToast('Control PC connected');
          senderConnected = true;
          pairingPulse.classList.add('is-connected');
          pairingNoteText.textContent = 'Control PC connected — waiting for screen share…';
          setStatus('connected', 'Control PC paired');
          break;

        case 'signal':
          handleWebRtcSignal(msg.data).catch((e) => console.error('[StageBeam]', e));
          break;

        case 'transport-mode':
          if (msg.transport === 'relay') {
            closePeerConnection({ keepRelay: true });
            activeTransport = 'relay';
            setStatus('waiting', 'Switching to Cloud Relay…');
            pairingNoteText.textContent = 'Direct P2P blocked — receiving via Cloud Relay…';
            // Only swap to relayCanvas if it already has painted frames!
            if (relayCanvas.width > 0 && relayCanvas.height > 0) {
              setStatus('live', 'Receiving (Cloud Relay)');
              updateLiveView(true, 'relay');
            }
          } else {
            activeTransport = 'p2p';
            if (isLive && remoteVideo.videoWidth > 0) updateLiveView(true, 'p2p');
          }
          break;

        case 'relay-codec':
          configureVideoDecoder(msg);
          break;

        case 'share-state':
          if (typeof msg.playoutDelaySec === 'number') {
            activePlayoutDelay = msg.playoutDelaySec;
            applyReceiverPlayoutDelay(pc, activePlayoutDelay);
          }
          if (msg.sharing) {
            if (msg.transport === 'relay') {
              activeTransport = 'relay';
            }
            updateBlankState(msg.blanked);
          } else {
            closeVideoDecoder();
            closePeerConnection();
            updateLiveView(false);
            if (senderConnected) {
              pairingNoteText.textContent = 'Screen share stopped — ready when you are.';
              setStatus('connected', 'Control PC paired');
            }
          }
          break;

        case 'quality-profile':
          if (typeof msg.playoutDelaySec === 'number') {
            activePlayoutDelay = msg.playoutDelaySec;
            applyReceiverPlayoutDelay(pc, activePlayoutDelay);
          }
          break;

        case 'blank-state':
          updateBlankState(msg.blanked);
          break;

        case 'peer-left':
          senderConnected = false;
          closeVideoDecoder();
          closePeerConnection();
          updateLiveView(false);
          pairingPulse.classList.remove('is-connected');
          pairingNoteText.textContent = 'Control PC disconnected. Waiting for a new connection…';
          setStatus('waiting', 'Waiting for Control PC');
          showToast('Control PC disconnected');
          break;

        case 'replaced':
          intentionalClose = true;
          setStatus('error', 'Opened in another tab');
          pairingNoteText.textContent = msg.message || 'This code was opened in another projector tab.';
          break;

        default:
          break;
      }
    });

    ws.addEventListener('close', () => {
      clearInterval(pingTimer);
      if (!intentionalClose) {
        setStatus('error', 'Reconnecting…');
        reconnectTimer = setTimeout(() => connectSignaling(currentCode), 1500);
      }
    });
  }

  function refreshPairingCode() {
    closePeerConnection();
    updateLiveView(false);
    sendJson({ type: 'kick-sender' });
    const newCode = generateSixDigitCode();
    intentionalClose = true;
    connectSignaling(newCode);
    showToast('Generated new pairing code');
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------

  codeDisplay.addEventListener('click', () => copyText(currentCode, 'Pairing code'));
  copyCodeBtn.addEventListener('click', () => copyText(currentCode, 'Pairing code'));
  copyUrlBtn.addEventListener('click', () => copyText(getFullShareUrl(currentCode), 'Control PC link'));
  refreshCodeBtn.addEventListener('click', refreshPairingCode);

  standbyFullscreenBtn.addEventListener('click', () => toggleFullscreen());
  hudFullscreenBtn.addEventListener('click', () => toggleFullscreen());
  fsToastBtn.addEventListener('click', () => toggleFullscreen(true));

  hudFitBtn.addEventListener('click', () => {
    fitCover = !fitCover;
    remoteVideo.classList.toggle('fit-cover', fitCover);
    relayCanvas.classList.toggle('fit-cover', fitCover);
    hudFitLabel.textContent = fitCover ? 'Fill' : 'Fit';
    revealHudTemporarily();
  });

  hudDisconnectBtn.addEventListener('click', refreshPairingCode);

  remoteVideo.addEventListener('dblclick', () => toggleFullscreen());
  relayCanvas.addEventListener('dblclick', () => toggleFullscreen());
  blankCurtain.addEventListener('dblclick', () => toggleFullscreen());
  remoteVideo.addEventListener('resize', () => updateResolutionLabel(remoteVideo.videoWidth, remoteVideo.videoHeight, 'P2P'));
  remoteVideo.addEventListener('loadedmetadata', () => updateResolutionLabel(remoteVideo.videoWidth, remoteVideo.videoHeight, 'P2P'));

  ['mousemove', 'pointerdown', 'touchstart'].forEach((evt) => {
    stage.addEventListener(evt, () => {
      if (isLive) revealHudTemporarily();
    });
  });

  document.addEventListener('fullscreenchange', updateFullscreenUI);
  document.addEventListener('webkitfullscreenchange', updateFullscreenUI);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'f' || e.key === 'F') {
      toggleFullscreen();
    } else if ((e.key === 'r' || e.key === 'R') && !isLive) {
      refreshPairingCode();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestWakeLock();
      if (!intentionalClose && (!ws || ws.readyState === WebSocket.CLOSED)) {
        connectSignaling(currentCode);
      }
    }
  });

  async function boot() {
    requestWakeLock();
    serverInfo = await fetchServerInfo();
    rtcConfig = buildRtcConfig(serverInfo);
    baseShareUrl = computeBaseShareUrl(serverInfo);
    connectUrlValue.textContent = baseShareUrl;
    connectSignaling('');
  }

  boot();
})();
