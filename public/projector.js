(() => {
  'use strict';

  const {
    PEER_PREFIX,
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    generateSixDigitCode,
    preferHighQualityVideoCodec,
    enhanceVideoSdp,
  } = window.StageBeam;

  // DOM
  const stage = document.getElementById('stage');
  const remoteVideo = document.getElementById('remoteVideo');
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

  // Shared State
  let mode = 'cloud-peerjs';
  let serverInfo = null;
  let rtcConfig = null;
  let currentCode = '';
  let baseShareUrl = '';
  let senderConnected = false;
  let isLive = false;
  let isBlanked = false;
  let fitCover = false;
  let activePlayoutDelay = QUALITY_PRESETS.full.playoutDelaySec;
  let hudHideTimer = null;
  let toastTimer = null;
  let wakeLock = null;

  // Local WebSocket Mode State
  let ws = null;
  let wsReconnectTimer = null;
  let pc = null;
  let pendingCandidates = [];

  // Cloud PeerJS Mode State
  let peer = null;
  let peerRetries = 0;
  let peerHeartbeatTimer = null;
  let activeDataConn = null;
  let activeMediaCall = null;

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

  function computeBaseShareUrl(info) {
    const hostIsLocal =
      location.hostname === 'localhost' || location.hostname === '127.0.0.1';

    if (
      info.mode === 'local-ws' &&
      hostIsLocal &&
      Array.isArray(info.lanIps) &&
      info.lanIps.length > 0
    ) {
      const ip = info.lanIps[0];
      return info.httpsEnabled
        ? `https://${ip}:${info.httpsPort}/send`
        : `http://${ip}:${info.httpPort}/send`;
    }
    if (info.mode === 'local-ws' && info.httpsEnabled && location.protocol === 'http:') {
      return `https://${location.hostname}:${info.httpsPort}/send`;
    }
    return `${location.origin}/send`;
  }

  // ---------------------------------------------------------------------------
  // Smooth Jitter-Buffer Tuning (quality & smoothness > raw latency)
  // ---------------------------------------------------------------------------

  function applyReceiverPlayoutDelay(pcObj, delaySec) {
    if (!pcObj || typeof pcObj.getReceivers !== 'function') return;
    const sec = typeof delaySec === 'number' ? delaySec : activePlayoutDelay;
    pcObj.getReceivers().forEach((receiver) => {
      if (receiver.track && receiver.track.kind === 'video') {
        try {
          if ('playoutDelayHint' in receiver) {
            receiver.playoutDelayHint = sec;
          }
          if ('jitterBufferTarget' in receiver) {
            receiver.jitterBufferTarget = Math.round(sec * 1000);
          }
        } catch {
          // Optional receiver hint
        }
      }
    });
  }

  function getActivePeerConnection() {
    if (mode === 'local-ws') return pc;
    return activeMediaCall ? activeMediaCall.peerConnection : null;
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
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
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

  function updateLiveView(active) {
    isLive = active;
    if (active) {
      standbyScreen.classList.add('is-hidden');
      remoteVideo.classList.add('is-visible');
      fsToast.classList.toggle('is-hidden', isFullscreen());
      revealHudTemporarily();
    } else {
      isBlanked = false;
      blankCurtain.classList.remove('is-visible');
      remoteVideo.classList.remove('is-visible');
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

  function updateResolutionLabel() {
    if (remoteVideo.videoWidth && remoteVideo.videoHeight) {
      hudRes.textContent = `${remoteVideo.videoWidth}×${remoteVideo.videoHeight}`;
    } else {
      hudRes.textContent = 'Live';
    }
  }

  function attachVideoOnlyStream(incomingStream, pcObj) {
    const videoTracks = incomingStream ? incomingStream.getVideoTracks() : [];
    if (videoTracks.length === 0) return;
    const videoOnly = new MediaStream(videoTracks);
    remoteVideo.srcObject = videoOnly;
    remoteVideo.muted = true;
    applyReceiverPlayoutDelay(pcObj, activePlayoutDelay);
    remoteVideo.play().catch(() => {});
    setStatus('live', 'Receiving screen');
    updateLiveView(true);

    videoTracks[0].addEventListener('ended', () => {
      updateLiveView(false);
      if (senderConnected) {
        setStatus('connected', 'Control PC paired');
        pairingNoteText.textContent = 'Control PC connected — waiting for screen share…';
      }
    });
  }

  function onSenderConnectedUI() {
    if (!senderConnected) {
      showToast('Control PC connected');
    }
    senderConnected = true;
    pairingPulse.classList.add('is-connected');
    pairingNoteText.textContent = 'Control PC connected — waiting for screen share…';
    setStatus('connected', 'Control PC paired');
  }

  function onSenderDisconnectedUI() {
    senderConnected = false;
    updateLiveView(false);
    pairingPulse.classList.remove('is-connected');
    pairingNoteText.textContent = 'Waiting for a Control PC to enter this code…';
    setStatus('waiting', 'Waiting for Control PC');
  }

  function handleQualityMessage(msg) {
    if (typeof msg.playoutDelaySec === 'number') {
      activePlayoutDelay = msg.playoutDelaySec;
      applyReceiverPlayoutDelay(getActivePeerConnection(), activePlayoutDelay);
    }
  }

  // ---------------------------------------------------------------------------
  // MODE 1: Cloud PeerJS Signaling (Vercel / HTTPS)
  // ---------------------------------------------------------------------------

  function destroyPeer() {
    clearInterval(peerHeartbeatTimer);
    peerHeartbeatTimer = null;
    if (activeMediaCall) {
      try { activeMediaCall.close(); } catch {}
      activeMediaCall = null;
    }
    if (activeDataConn) {
      try { activeDataConn.close(); } catch {}
      activeDataConn = null;
    }
    if (peer) {
      try { peer.destroy(); } catch {}
      peer = null;
    }
  }

  function acceptDataConnection(conn, takeover) {
    if (activeDataConn && activeDataConn !== conn && activeDataConn.open && !takeover) {
      try {
        conn.send({
          type: 'join-error',
          inUse: true,
          message: 'Another control PC is already connected to this projector.',
        });
      } catch {}
      setTimeout(() => {
        try { conn.close(); } catch {}
      }, 300);
      return false;
    }

    if (activeDataConn && activeDataConn !== conn) {
      try {
        activeDataConn.send({
          type: 'replaced',
          message: 'Another control PC took over this projector.',
        });
        activeDataConn.close();
      } catch {}
      if (activeMediaCall) {
        try { activeMediaCall.close(); } catch {}
        activeMediaCall = null;
      }
      updateLiveView(false);
    }

    activeDataConn = conn;
    try {
      conn.send({ type: 'joined', code: currentCode });
    } catch {}
    onSenderConnectedUI();
    return true;
  }

  function startPeerProjector(preferredCode) {
    if (typeof window.Peer !== 'function') {
      setStatus('error', 'Signaling library missing');
      pairingNoteText.textContent = 'Could not load PeerJS signaling library. Refresh the page.';
      return;
    }

    destroyPeer();
    const candidateCode =
      preferredCode && preferredCode.length === 6 ? preferredCode : generateSixDigitCode();

    setStatus('waiting', 'Creating room…');
    pairingNoteText.textContent = 'Registering secure 6-digit pairing code…';

    const host = (serverInfo && serverInfo.signalingHost) || '0.peerjs.com';
    const port = Number((serverInfo && serverInfo.signalingPort) || 443);
    const path = (serverInfo && serverInfo.signalingPath) || '/';

    peer = new window.Peer(`${PEER_PREFIX}${candidateCode}`, {
      host,
      port,
      path,
      secure: true,
      pingInterval: 5000,
      config: rtcConfig,
    });

    peer.on('open', () => {
      peerRetries = 0;
      renderCode(candidateCode);
      senderConnected = false;
      pairingPulse.classList.remove('is-connected');
      pairingNoteText.textContent = 'Waiting for a Control PC to enter this code…';
      setStatus('waiting', 'Waiting for Control PC');

      // Actively detect silent socket drops on cloud signaling and reconnect
      clearInterval(peerHeartbeatTimer);
      peerHeartbeatTimer = setInterval(() => {
        if (!peer || peer.destroyed) return;
        const socketClosed =
          peer.socket &&
          typeof peer.socket._wsOpen === 'function' &&
          !peer.socket._wsOpen();
        if (peer.disconnected || socketClosed) {
          try { peer.reconnect(); } catch {}
        }
      }, 10000);
    });

    peer.on('connection', (conn) => {
      const takeover = Boolean(conn.metadata && conn.metadata.takeover);

      conn.on('open', () => {
        acceptDataConnection(conn, takeover);
      });

      // Handle idempotent join-hello retries from Control PC (eliminates open-race drops)
      conn.on('data', (msg) => {
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'join-hello') {
          acceptDataConnection(conn, Boolean(msg.takeover) || takeover);
          return;
        }
        if (msg.type === 'ping') {
          try { conn.send({ type: 'pong' }); } catch {}
          return;
        }

        if (activeDataConn !== conn) return;

        if (msg.type === 'share-state') {
          if (msg.sharing) {
            handleQualityMessage(msg);
            updateBlankState(msg.blanked);
          } else {
            if (activeMediaCall) {
              try { activeMediaCall.close(); } catch {}
              activeMediaCall = null;
            }
            updateLiveView(false);
            if (senderConnected) {
              pairingNoteText.textContent = 'Screen share stopped — ready when you are.';
              setStatus('connected', 'Control PC paired');
            }
          }
        } else if (msg.type === 'quality-profile') {
          handleQualityMessage(msg);
        } else if (msg.type === 'blank-state') {
          updateBlankState(msg.blanked);
        } else if (msg.type === 'request-disconnect') {
          try { conn.close(); } catch {}
        }
      });

      conn.on('close', () => {
        if (activeDataConn === conn) {
          activeDataConn = null;
          if (activeMediaCall) {
            try { activeMediaCall.close(); } catch {}
            activeMediaCall = null;
          }
          onSenderDisconnectedUI();
          showToast('Control PC disconnected');
        }
      });
    });

    peer.on('call', (call) => {
      // Only allow media from the currently paired Control PC
      if (!activeDataConn || call.peer !== activeDataConn.peer) {
        try { call.close(); } catch {}
        return;
      }

      if (activeMediaCall && activeMediaCall !== call) {
        try { activeMediaCall.close(); } catch {}
      }

      activeMediaCall = call;

      // Receive-only answer with NO unsafe SDP mutation or concurrent codec race
      call.answer();

      if (call.peerConnection) {
        call.peerConnection.addEventListener('connectionstatechange', () => {
          if (call.peerConnection && call.peerConnection.connectionState === 'connected') {
            applyReceiverPlayoutDelay(call.peerConnection, activePlayoutDelay);
          }
        });
      }

      call.on('stream', (remoteStream) => {
        if (activeMediaCall !== call) return;
        attachVideoOnlyStream(remoteStream, call.peerConnection);
      });

      call.on('close', () => {
        if (activeMediaCall === call) {
          activeMediaCall = null;
          updateLiveView(false);
          if (senderConnected) {
            setStatus('connected', 'Control PC paired');
            pairingNoteText.textContent = 'Control PC connected — waiting for screen share…';
          }
        }
      });

      call.on('error', (err) => {
        console.error('[StageBeam] Incoming stream error:', err);
        if (activeMediaCall === call) {
          activeMediaCall = null;
          updateLiveView(false);
          showToast('Stream interrupted — waiting for presenter retry…');
        }
      });
    });

    peer.on('disconnected', () => {
      if (peer && !peer.destroyed) {
        setStatus('error', 'Reconnecting…');
        setTimeout(() => {
          if (peer && !peer.destroyed && peer.disconnected) {
            try { peer.reconnect(); } catch {}
          }
        }, 1200);
      }
    });

    peer.on('error', (err) => {
      if (err && err.type === 'unavailable-id' && peerRetries < 6) {
        peerRetries += 1;
        startPeerProjector('');
        return;
      }
      if (err && (err.type === 'network' || err.type === 'server-error')) {
        setStatus('error', 'Reconnecting…');
        pairingNoteText.textContent = 'Signaling interrupted — retrying connection…';
        setTimeout(() => {
          if (peer && !peer.destroyed && peer.disconnected) {
            try { peer.reconnect(); } catch {}
          }
        }, 2000);
        return;
      }
      setStatus('error', 'Connection error');
      pairingNoteText.textContent = 'Signaling interrupted. Click New Code to reconnect.';
    });
  }

  // ---------------------------------------------------------------------------
  // MODE 2: Local Built-In WebSocket Signaling (Offline LAN / node server.js)
  // ---------------------------------------------------------------------------

  function closeLocalPc() {
    pendingCandidates = [];
    if (pc) {
      pc.ontrack = null;
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch {}
      pc = null;
    }
    updateLiveView(false);
  }

  function createLocalPc() {
    closeLocalPc();
    pc = new RTCPeerConnection(rtcConfig);

    pc.onicecandidate = (event) => {
      if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'signal', data: { type: 'ice', candidate: event.candidate } }));
      }
    };

    pc.ontrack = (event) => {
      if (event.track.kind !== 'video') return;
      const stream = event.streams && event.streams[0]
        ? event.streams[0]
        : new MediaStream([event.track]);
      attachVideoOnlyStream(stream, pc);
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'failed') {
        showToast('Stream connection lost. Waiting for retry…');
        updateLiveView(false);
      } else if (pc.connectionState === 'disconnected') {
        hudRes.textContent = 'Reconnecting…';
      } else if (pc.connectionState === 'connected') {
        updateResolutionLabel();
        applyReceiverPlayoutDelay(pc, activePlayoutDelay);
      }
    };
    return pc;
  }

  async function handleLocalSignal(data) {
    if (!data || !data.type) return;
    if (data.type === 'offer') {
      const peerConn = createLocalPc();
      await peerConn.setRemoteDescription(new RTCSessionDescription(data.sdp));
      while (pendingCandidates.length > 0) {
        try { await peerConn.addIceCandidate(pendingCandidates.shift()); } catch {}
      }
      const answer = await peerConn.createAnswer();
      await peerConn.setLocalDescription(answer);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'signal', data: { type: 'answer', sdp: peerConn.localDescription } }));
      }
    } else if (data.type === 'ice' && data.candidate) {
      if (pc && pc.remoteDescription) {
        try { await pc.addIceCandidate(data.candidate); } catch {}
      } else {
        pendingCandidates.push(data.candidate);
      }
    }
  }

  function connectLocalWs() {
    clearTimeout(wsReconnectTimer);
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${location.host}/ws`);

    ws.addEventListener('open', () => {
      setStatus('waiting', 'Ready to pair');
      ws.send(JSON.stringify({ type: 'register-projector', preferredCode: currentCode || undefined }));
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      switch (msg.type) {
        case 'room-created':
          renderCode(msg.code);
          closeLocalPc();
          onSenderDisconnectedUI();
          break;
        case 'sender-joined':
          onSenderConnectedUI();
          break;
        case 'signal':
          handleLocalSignal(msg.data).catch((e) => console.error('[StageBeam]', e));
          break;
        case 'share-state':
          if (msg.sharing) {
            handleQualityMessage(msg);
            updateBlankState(msg.blanked);
          } else {
            updateLiveView(false);
            if (senderConnected) {
              pairingNoteText.textContent = 'Screen share stopped — ready when you are.';
              setStatus('connected', 'Control PC paired');
            }
          }
          break;
        case 'quality-profile':
          handleQualityMessage(msg);
          break;
        case 'blank-state':
          updateBlankState(msg.blanked);
          break;
        case 'peer-left':
          closeLocalPc();
          onSenderDisconnectedUI();
          showToast('Control PC disconnected');
          break;
        default:
          break;
      }
    });

    ws.addEventListener('close', () => {
      setStatus('error', 'Reconnecting…');
      wsReconnectTimer = setTimeout(connectLocalWs, 1500);
    });
  }

  // ---------------------------------------------------------------------------
  // Actions & Events
  // ---------------------------------------------------------------------------

  function refreshPairingCode() {
    if (mode === 'local-ws') {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'refresh-code' }));
        showToast('Generated new pairing code');
      }
    } else {
      if (activeDataConn && activeDataConn.open) {
        try {
          activeDataConn.send({ type: 'peer-left', role: 'projector', reason: 'code-refreshed' });
        } catch {}
      }
      startPeerProjector('');
      showToast('Generated new pairing code');
    }
  }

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
    hudFitLabel.textContent = fitCover ? 'Fill' : 'Fit';
    revealHudTemporarily();
  });

  hudDisconnectBtn.addEventListener('click', refreshPairingCode);

  remoteVideo.addEventListener('dblclick', () => toggleFullscreen());
  blankCurtain.addEventListener('dblclick', () => toggleFullscreen());
  remoteVideo.addEventListener('resize', updateResolutionLabel);
  remoteVideo.addEventListener('loadedmetadata', updateResolutionLabel);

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
      if (peer && !peer.destroyed && peer.disconnected) {
        try { peer.reconnect(); } catch {}
      }
    }
  });

  window.addEventListener('beforeunload', destroyPeer);

  // Boot
  async function boot() {
    requestWakeLock();
    serverInfo = await fetchServerInfo();
    rtcConfig = buildRtcConfig(serverInfo);
    mode = serverInfo.mode === 'local-ws' ? 'local-ws' : 'cloud-peerjs';
    baseShareUrl = computeBaseShareUrl(serverInfo);
    connectUrlValue.textContent = baseShareUrl;

    if (mode === 'local-ws') {
      connectLocalWs();
    } else {
      startPeerProjector('');
    }
  }

  boot();
})();
