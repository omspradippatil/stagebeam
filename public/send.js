(() => {
  'use strict';

  const { PEER_PREFIX, ICE_SERVERS, fetchServerInfo } = window.StageBeam;

  const QUALITY_PRESETS = {
    sharp: {
      width: 1920,
      height: 1080,
      frameRate: 15,
      maxBitrate: 2_500_000,
      contentHint: 'detail',
      degradationPreference: 'maintain-resolution',
    },
    balanced: {
      width: 1920,
      height: 1080,
      frameRate: 30,
      maxBitrate: 5_000_000,
      contentHint: 'detail',
      degradationPreference: 'maintain-resolution',
    },
    smooth: {
      width: 1920,
      height: 1080,
      frameRate: 60,
      maxBitrate: 8_000_000,
      contentHint: 'motion',
      degradationPreference: 'balanced',
    },
  };

  // DOM
  const statusPill = document.getElementById('statusPill');
  const statusText = document.getElementById('statusText');
  const insecureBanner = document.getElementById('insecureBanner');
  const insecureBannerBody = document.getElementById('insecureBannerBody');

  const connectCard = document.getElementById('connectCard');
  const codeForm = document.getElementById('codeForm');
  const digitInputs = Array.from({ length: 6 }, (_, i) => document.getElementById(`digit-${i}`));
  const codeError = document.getElementById('codeError');
  const connectBtn = document.getElementById('connectBtn');
  const takeoverBtn = document.getElementById('takeoverBtn');

  const controlCard = document.getElementById('controlCard');
  const pairedCodeDisplay = document.getElementById('pairedCodeDisplay');
  const disconnectBtn = document.getElementById('disconnectBtn');

  const qualityOptions = Array.from(document.querySelectorAll('.quality-option'));
  const localPreview = document.getElementById('localPreview');
  const previewEmpty = document.getElementById('previewEmpty');
  const previewPill = document.getElementById('previewPill');
  const previewPillText = document.getElementById('previewPillText');

  const metricsRow = document.getElementById('metricsRow');
  const metricRes = document.getElementById('metricRes');
  const metricFps = document.getElementById('metricFps');
  const metricBitrate = document.getElementById('metricBitrate');
  const metricState = document.getElementById('metricState');

  const startShareBtn = document.getElementById('startShareBtn');
  const switchScreenBtn = document.getElementById('switchScreenBtn');
  const blankToggleBtn = document.getElementById('blankToggleBtn');
  const blankToggleLabel = document.getElementById('blankToggleLabel');
  const stopShareBtn = document.getElementById('stopShareBtn');
  const toastEl = document.getElementById('toast');

  // Shared State
  let mode = 'cloud-peerjs';
  let serverInfo = null;
  let pairedCode = '';
  let selectedPreset = 'balanced';
  let localStream = null;
  let videoSender = null;
  let isBlanked = false;
  let statsTimer = null;
  let lastBytesSent = 0;
  let lastStatsTime = 0;
  let toastTimer = null;

  // Local WebSocket Mode State
  let ws = null;
  let wsReconnectTimer = null;
  let pendingJoinCode = '';
  let pendingTakeover = false;
  let localPc = null;
  let pendingCandidates = [];

  // Cloud PeerJS Mode State
  let peer = null;
  let peerDataConn = null;
  let peerMediaCall = null;
  let connectingCode = '';
  let connectTimeoutTimer = null;

  // ---------------------------------------------------------------------------
  // UI & Utilities
  // ---------------------------------------------------------------------------

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2500);
  }

  function setStatus(kind, text) {
    statusPill.className = 'status-pill';
    if (kind) statusPill.classList.add(`is-${kind}`);
    statusText.textContent = text;
  }

  function setCodeError(message, showTakeover = false) {
    codeError.textContent = message || '';
    digitInputs.forEach((input) => input.classList.toggle('is-invalid', Boolean(message)));
    takeoverBtn.classList.toggle('is-hidden', !showTakeover);
  }

  function getEnteredCode() {
    return digitInputs.map((i) => i.value.replace(/\D/g, '')).join('');
  }

  function fillCodeInputs(digits) {
    const clean = digits.replace(/\D/g, '').slice(0, 6);
    digitInputs.forEach((input, idx) => {
      input.value = clean[idx] || '';
    });
    digitInputs[Math.min(clean.length, 5)].focus();
  }

  function formatCode(code) {
    if (!code || code.length !== 6) return '--- – ---';
    return `${code.slice(0, 3)} – ${code.slice(3)}`;
  }

  function enterPairedUI(code) {
    clearTimeout(connectTimeoutTimer);
    connectingCode = '';
    pairedCode = code;
    pairedCodeDisplay.textContent = formatCode(code);
    connectBtn.disabled = false;
    setCodeError('', false);
    connectCard.classList.add('is-hidden');
    controlCard.classList.remove('is-hidden');
    setStatus('connected', 'Connected to projector');
    showToast('Paired with projector');
  }

  function returnToCodeScreen() {
    clearTimeout(connectTimeoutTimer);
    connectingCode = '';
    pairedCode = '';
    connectBtn.disabled = false;
    connectCard.classList.remove('is-hidden');
    controlCard.classList.add('is-hidden');
    setStatus('', 'Not connected');
    digitInputs[0].focus();
  }

  function checkSecureContext(info) {
    const hasDisplayMedia = Boolean(
      navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'
    );
    if (window.isSecureContext && hasDisplayMedia) return;

    insecureBanner.classList.remove('is-hidden');
    if (info && info.mode === 'local-ws' && info.httpsEnabled) {
      const httpsUrl = `https://${location.hostname}:${info.httpsPort}/send`;
      insecureBannerBody.textContent = '';
      const t1 = document.createTextNode(
        'Your browser requires HTTPS to share your screen from another PC. '
      );
      const a = document.createElement('a');
      a.href = httpsUrl;
      a.textContent = `Switch to ${httpsUrl}`;
      const t2 = document.createTextNode(' (accept the local certificate prompt once).');
      insecureBannerBody.append(t1, a, t2);
    }
  }

  // ---------------------------------------------------------------------------
  // Strict Screen-Only Capture & Encoding Params
  // ---------------------------------------------------------------------------

  async function captureScreenOnly() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      throw new Error('Screen sharing is unavailable on this URL. Open the HTTPS address instead.');
    }
    const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.balanced;

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: preset.width },
        height: { ideal: preset.height },
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      },
      audio: false,
    });

    // Guarantee screen video only
    stream.getAudioTracks().forEach((track) => {
      track.stop();
      stream.removeTrack(track);
    });

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error('No screen video track was selected.');
    }
    return { stream, videoTrack };
  }

  async function applyEncodingParams(sender, track, presetKey) {
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.balanced;
    try {
      if ('contentHint' in track) track.contentHint = preset.contentHint;
    } catch {}
    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = preset.maxBitrate;
      params.encodings[0].maxFramerate = preset.frameRate;
      params.degradationPreference = preset.degradationPreference;
      await sender.setParameters(params);
    } catch {}
  }

  function updateSharingUI(active) {
    startShareBtn.classList.toggle('is-hidden', active);
    switchScreenBtn.classList.toggle('is-hidden', !active);
    blankToggleBtn.classList.toggle('is-hidden', !active);
    stopShareBtn.classList.toggle('is-hidden', !active);
    previewEmpty.classList.toggle('is-hidden', active);
    previewPill.classList.toggle('is-hidden', !active);
    metricsRow.classList.toggle('is-hidden', !active);

    if (!active) {
      isBlanked = false;
      updateBlankUI();
      localPreview.srcObject = null;
      metricRes.textContent = '—';
      metricFps.textContent = '—';
      metricBitrate.textContent = '—';
      metricState.textContent = 'Idle';
    }
  }

  function updateBlankUI() {
    blankToggleLabel.textContent = isBlanked ? 'Resume Screen' : 'Blank Screen';
    previewPill.classList.toggle('is-blanked', isBlanked);
    previewPillText.textContent = isBlanked ? 'PROJECTOR BLANKED' : 'LIVE ON PROJECTOR';
    if (localStream) {
      setStatus(isBlanked ? 'waiting' : 'live', isBlanked ? 'Screen blanked' : 'Sharing screen');
    }
  }

  function attachTrackEndedListener(track) {
    track.addEventListener('ended', () => {
      if (localStream && localStream.getVideoTracks()[0] === track) {
        stopSharing({ notifyServer: true });
      }
    });
  }

  function sendControlMessage(payload) {
    if (mode === 'local-ws') {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    } else if (peerDataConn && peerDataConn.open) {
      peerDataConn.send(payload);
    }
  }

  function getActivePeerConnection() {
    if (mode === 'local-ws') return localPc;
    return peerMediaCall ? peerMediaCall.peerConnection : null;
  }

  function bindConnectionStateMonitor(pcObj, track) {
    if (!pcObj) return;
    pcObj.addEventListener('connectionstatechange', () => {
      const state = pcObj.connectionState;
      const map = {
        new: 'Starting',
        connecting: 'Connecting',
        connected: 'Direct',
        disconnected: 'Unstable',
        failed: 'Failed',
        closed: 'Closed',
      };
      metricState.textContent = map[state] || state;
      if (state === 'connected' && videoSender && track) {
        applyEncodingParams(videoSender, track, selectedPreset);
      }
    });
  }

  function startStatsLoop() {
    stopStatsLoop();
    statsTimer = setInterval(async () => {
      const pcObj = getActivePeerConnection();
      if (!pcObj || !localStream) return;
      try {
        const stats = await pcObj.getStats();
        stats.forEach((report) => {
          if (report.type === 'outbound-rtp' && report.kind === 'video') {
            if (report.frameWidth && report.frameHeight) {
              metricRes.textContent = `${report.frameWidth}×${report.frameHeight}`;
            }
            if (typeof report.framesPerSecond === 'number') {
              metricFps.textContent = `${Math.round(report.framesPerSecond)} fps`;
            }
            const now = report.timestamp;
            if (lastStatsTime && typeof report.bytesSent === 'number') {
              const dt = (now - lastStatsTime) / 1000;
              if (dt > 0) {
                const mbps = ((report.bytesSent - lastBytesSent) * 8) / dt / 1_000_000;
                metricBitrate.textContent = `${mbps.toFixed(1)} Mbps`;
              }
            }
            lastBytesSent = report.bytesSent || 0;
            lastStatsTime = now;
          }
        });
      } catch {}
    }, 1000);
  }

  function stopStatsLoop() {
    clearInterval(statsTimer);
    statsTimer = null;
    lastBytesSent = 0;
    lastStatsTime = 0;
  }

  // ---------------------------------------------------------------------------
  // MODE 1: Cloud PeerJS Signaling (Vercel / HTTPS)
  // ---------------------------------------------------------------------------

  function ensurePeerInstance() {
    return new Promise((resolve, reject) => {
      if (peer && !peer.destroyed && peer.open) {
        resolve(peer);
        return;
      }
      if (typeof window.Peer !== 'function') {
        reject(new Error('Signaling library failed to load. Please refresh.'));
        return;
      }
      if (peer) {
        try { peer.destroy(); } catch {}
      }
      const host = (serverInfo && serverInfo.signalingHost) || '0.peerjs.com';
      peer = new window.Peer(undefined, {
        host,
        port: 443,
        path: '/',
        secure: true,
        config: { iceServers: ICE_SERVERS },
      });

      const onOpen = () => {
        cleanup();
        resolve(peer);
      };
      const onError = (err) => {
        if (err && err.type === 'peer-unavailable') {
          if (connectingCode) {
            clearTimeout(connectTimeoutTimer);
            connectingCode = '';
            connectBtn.disabled = false;
            setCodeError(
              'No projector found for that code. Check the screen and try again.',
              false
            );
            setStatus('error', 'Projector not found');
          }
          return;
        }
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        peer.off('open', onOpen);
      };

      peer.on('open', onOpen);
      peer.on('error', onError);
    });
  }

  async function joinViaPeerJs(code, takeover) {
    setCodeError('', false);
    connectBtn.disabled = true;
    setStatus('waiting', 'Connecting…');
    connectingCode = code;

    try {
      const p = await ensurePeerInstance();
      if (peerDataConn) {
        try { peerDataConn.close(); } catch {}
        peerDataConn = null;
      }

      const targetId = `${PEER_PREFIX}${code}`;
      const conn = p.connect(targetId, {
        reliable: true,
        metadata: { takeover: Boolean(takeover) },
      });
      peerDataConn = conn;

      clearTimeout(connectTimeoutTimer);
      connectTimeoutTimer = setTimeout(() => {
        if (!pairedCode && connectingCode === code) {
          connectingCode = '';
          connectBtn.disabled = false;
          try { conn.close(); } catch {}
          setCodeError(
            'Could not reach that projector. Verify the code and keep the Projector page open.',
            false
          );
          setStatus('error', 'Timed out');
        }
      }, 9000);

      conn.on('data', (msg) => {
        if (peerDataConn !== conn || !msg || typeof msg.type !== 'string') return;
        if (msg.type === 'joined') {
          enterPairedUI(msg.code || code);
        } else if (msg.type === 'join-error') {
          clearTimeout(connectTimeoutTimer);
          connectingCode = '';
          connectBtn.disabled = false;
          setCodeError(msg.message || 'Could not connect to projector.', Boolean(msg.inUse));
          setStatus('error', 'Pairing failed');
        } else if (msg.type === 'replaced') {
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          setCodeError(msg.message || 'Another control PC took over this projector.', false);
        } else if (msg.type === 'peer-left') {
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          showToast('Projector disconnected or changed its code.');
        }
      });

      conn.on('close', () => {
        if (peerDataConn === conn) {
          peerDataConn = null;
          if (pairedCode) {
            stopSharing({ notifyServer: false });
            returnToCodeScreen();
            showToast('Projector disconnected.');
          }
        }
      });

      conn.on('error', () => {
        if (connectingCode === code) {
          clearTimeout(connectTimeoutTimer);
          connectingCode = '';
          connectBtn.disabled = false;
          setCodeError('Connection error. Please try again.', false);
          setStatus('error', 'Pairing failed');
        }
      });
    } catch (err) {
      clearTimeout(connectTimeoutTimer);
      connectingCode = '';
      connectBtn.disabled = false;
      setCodeError((err && err.message) || 'Could not reach signaling server.', false);
      setStatus('error', 'Offline');
    }
  }

  // ---------------------------------------------------------------------------
  // MODE 2: Local WebSocket Signaling (node server.js)
  // ---------------------------------------------------------------------------

  function ensureLocalWs() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    clearTimeout(wsReconnectTimer);
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${location.host}/ws`);

    ws.addEventListener('open', () => {
      if (pendingJoinCode) {
        const c = pendingJoinCode;
        const t = pendingTakeover;
        pendingJoinCode = '';
        pendingTakeover = false;
        joinViaLocalWs(c, t);
      } else if (pairedCode) {
        setStatus('connected', `Paired · ${formatCode(pairedCode)}`);
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      switch (msg.type) {
        case 'joined':
          enterPairedUI(msg.code);
          break;
        case 'join-error':
          connectBtn.disabled = false;
          setCodeError(msg.message || 'Could not connect to projector.', Boolean(msg.inUse));
          setStatus('error', 'Pairing failed');
          break;
        case 'signal':
          handleLocalSignal(msg.data).catch((e) => console.error('[StageBeam]', e));
          break;
        case 'peer-left':
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          showToast('Projector disconnected or changed its code.');
          break;
        case 'replaced':
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          setCodeError(msg.message || 'Another control PC took over this projector.', false);
          break;
        default:
          break;
      }
    });

    ws.addEventListener('close', () => {
      if (pairedCode) setStatus('error', 'Connection lost — retrying…');
      wsReconnectTimer = setTimeout(ensureLocalWs, 1500);
    });
  }

  function joinViaLocalWs(code, takeover) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      pendingJoinCode = code;
      pendingTakeover = Boolean(takeover);
      ensureLocalWs();
      return;
    }
    connectBtn.disabled = true;
    ws.send(JSON.stringify({ type: 'join-room', code, takeover: Boolean(takeover) }));
  }

  async function handleLocalSignal(data) {
    if (!localPc || !data || !data.type) return;
    if (data.type === 'answer') {
      await localPc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      while (pendingCandidates.length > 0) {
        try { await localPc.addIceCandidate(pendingCandidates.shift()); } catch {}
      }
    } else if (data.type === 'ice' && data.candidate) {
      if (localPc.remoteDescription) {
        try { await localPc.addIceCandidate(data.candidate); } catch {}
      } else {
        pendingCandidates.push(data.candidate);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Start / Switch / Stop Sharing (Unified Across Both Modes)
  // ---------------------------------------------------------------------------

  async function startSharing() {
    let capture;
    try {
      capture = await captureScreenOnly();
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
        showToast('Screen selection cancelled');
      } else {
        showToast(err.message || 'Could not start screen sharing');
      }
      return;
    }

    stopSharing({ notifyServer: false });

    localStream = capture.stream;
    const videoTrack = capture.videoTrack;
    attachTrackEndedListener(videoTrack);

    localPreview.srcObject = localStream;
    updateSharingUI(true);
    setStatus('live', 'Sharing screen');
    sendControlMessage({ type: 'share-state', sharing: true, label: videoTrack.label || 'Screen' });

    if (mode === 'local-ws') {
      localPc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      localPc.onicecandidate = (event) => {
        if (event.candidate) {
          sendControlMessage({ type: 'signal', data: { type: 'ice', candidate: event.candidate } });
        }
      };
      bindConnectionStateMonitor(localPc, videoTrack);
      videoSender = localPc.addTrack(videoTrack, localStream);
      await applyEncodingParams(videoSender, videoTrack, selectedPreset);

      const offer = await localPc.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
      });
      await localPc.setLocalDescription(offer);
      sendControlMessage({ type: 'signal', data: { type: 'offer', sdp: localPc.localDescription } });
    } else {
      if (!peer || !pairedCode) {
        stopSharing({ notifyServer: false });
        showToast('Not paired with a projector.');
        return;
      }
      peerMediaCall = peer.call(`${PEER_PREFIX}${pairedCode}`, localStream);
      if (peerMediaCall && peerMediaCall.peerConnection) {
        const pcObj = peerMediaCall.peerConnection;
        videoSender = pcObj.getSenders().find((s) => s.track && s.track.kind === 'video') || null;
        await applyEncodingParams(videoSender, videoTrack, selectedPreset);
        bindConnectionStateMonitor(pcObj, videoTrack);
      }
      peerMediaCall.on('close', () => {
        if (localStream) stopSharing({ notifyServer: false });
      });
      peerMediaCall.on('error', () => {
        showToast('Stream interrupted. Click Share Screen to retry.');
      });
    }

    startStatsLoop();
  }

  async function switchScreen() {
    if (!videoSender) return startSharing();

    let capture;
    try {
      capture = await captureScreenOnly();
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return;
      showToast(err.message || 'Could not switch screen');
      return;
    }

    const oldStream = localStream;
    localStream = capture.stream;
    const newTrack = capture.videoTrack;
    attachTrackEndedListener(newTrack);

    await videoSender.replaceTrack(newTrack);
    await applyEncodingParams(videoSender, newTrack, selectedPreset);

    if (oldStream) oldStream.getTracks().forEach((t) => t.stop());
    localPreview.srcObject = localStream;
    showToast('Switched shared screen');
  }

  function stopSharing({ notifyServer = true } = {}) {
    stopStatsLoop();
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }
    videoSender = null;
    pendingCandidates = [];

    if (localPc) {
      try { localPc.close(); } catch {}
      localPc = null;
    }
    if (peerMediaCall) {
      try { peerMediaCall.close(); } catch {}
      peerMediaCall = null;
    }

    updateSharingUI(false);
    if (pairedCode) setStatus('connected', 'Connected to projector');
    if (notifyServer) sendControlMessage({ type: 'share-state', sharing: false });
  }

  function toggleBlank() {
    if (!localStream) return;
    isBlanked = !isBlanked;
    updateBlankUI();
    sendControlMessage({ type: 'blank-state', blanked: isBlanked });
  }

  function connectWithCode(code, takeover) {
    if (mode === 'local-ws') {
      joinViaLocalWs(code, takeover);
    } else {
      joinViaPeerJs(code, takeover);
    }
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------

  digitInputs.forEach((input, idx) => {
    input.addEventListener('input', (e) => {
      setCodeError('', false);
      const raw = e.target.value.replace(/\D/g, '');
      if (raw.length > 1) {
        fillCodeInputs(raw);
        return;
      }
      e.target.value = raw;
      if (raw && idx < 5) digitInputs[idx + 1].focus();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !input.value && idx > 0) {
        digitInputs[idx - 1].value = '';
        digitInputs[idx - 1].focus();
        e.preventDefault();
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        digitInputs[idx - 1].focus();
      } else if (e.key === 'ArrowRight' && idx < 5) {
        digitInputs[idx + 1].focus();
      }
    });

    input.addEventListener('paste', (e) => {
      const pasted = (e.clipboardData || window.clipboardData).getData('text');
      const digits = pasted.replace(/\D/g, '');
      if (digits.length > 0) {
        e.preventDefault();
        setCodeError('', false);
        fillCodeInputs(digits);
      }
    });

    input.addEventListener('focus', () => input.select());
  });

  codeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = getEnteredCode();
    if (code.length !== 6) {
      setCodeError('Please enter all 6 digits shown on the Projector Screen.', false);
      const firstEmpty = digitInputs.find((i) => !i.value);
      if (firstEmpty) firstEmpty.focus();
      return;
    }
    connectWithCode(code, false);
  });

  takeoverBtn.addEventListener('click', () => {
    const code = getEnteredCode();
    if (code.length === 6) connectWithCode(code, true);
  });

  qualityOptions.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedPreset = btn.dataset.preset;
      qualityOptions.forEach((opt) => {
        const active = opt === btn;
        opt.classList.toggle('is-active', active);
        opt.setAttribute('aria-checked', String(active));
      });
      if (videoSender && localStream) {
        const track = localStream.getVideoTracks()[0];
        if (track) applyEncodingParams(videoSender, track, selectedPreset);
        showToast(`Switched quality to ${btn.querySelector('strong').textContent}`);
      }
    });
  });

  startShareBtn.addEventListener('click', startSharing);
  switchScreenBtn.addEventListener('click', switchScreen);
  blankToggleBtn.addEventListener('click', toggleBlank);
  stopShareBtn.addEventListener('click', () => stopSharing({ notifyServer: true }));

  disconnectBtn.addEventListener('click', () => {
    stopSharing({ notifyServer: true });
    sendControlMessage({ type: 'request-disconnect' });
    if (peerDataConn) {
      try { peerDataConn.close(); } catch {}
      peerDataConn = null;
    }
    returnToCodeScreen();
  });

  document.addEventListener('keydown', (e) => {
    if (
      (e.key === 'b' || e.key === 'B') &&
      localStream &&
      document.activeElement.tagName !== 'INPUT'
    ) {
      toggleBlank();
    }
  });

  window.addEventListener('beforeunload', () => {
    stopSharing({ notifyServer: true });
    if (peer) {
      try { peer.destroy(); } catch {}
    }
  });

  // Boot
  async function boot() {
    const params = new URLSearchParams(location.search);
    const prefill = params.get('code');
    if (prefill) {
      fillCodeInputs(prefill);
    } else {
      digitInputs[0].focus();
    }

    serverInfo = await fetchServerInfo();
    mode = serverInfo.mode === 'local-ws' ? 'local-ws' : 'cloud-peerjs';
    checkSecureContext(serverInfo);

    if (mode === 'local-ws') {
      ensureLocalWs();
    }
  }

  boot();
})();
