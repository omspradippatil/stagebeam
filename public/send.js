(() => {
  'use strict';

  const {
    PEER_PREFIX,
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    preferHighQualityVideoCodec,
    enhanceVideoSdp,
  } = window.StageBeam;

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
  let rtcConfig = null;
  let pairedCode = '';
  let selectedPreset = 'full';
  let localStream = null;
  let videoSender = null;
  let isBlanked = false;
  let statsTimer = null;
  let lastBytesSent = 0;
  let lastStatsTime = 0;
  let toastTimer = null;
  let isIntentionalStop = false;
  let streamRetryCount = 0;
  let streamRetryTimer = null;
  const MAX_STREAM_RETRIES = 3;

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
  let helloRetryTimer = null;
  let keepaliveTimer = null;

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

  function clearPairingTimers() {
    clearTimeout(connectTimeoutTimer);
    clearInterval(helloRetryTimer);
    connectTimeoutTimer = null;
    helloRetryTimer = null;
  }

  function enterPairedUI(code) {
    if (pairedCode === code && !controlCard.classList.contains('is-hidden')) return;
    clearPairingTimers();
    connectingCode = '';
    pairedCode = code;
    pairedCodeDisplay.textContent = formatCode(code);
    connectBtn.disabled = false;
    setCodeError('', false);
    connectCard.classList.add('is-hidden');
    controlCard.classList.remove('is-hidden');
    setStatus('connected', 'Connected to projector');
    showToast('Paired with projector');

    clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => {
      if (mode === 'cloud-peerjs' && peerDataConn && peerDataConn.open) {
        try { peerDataConn.send({ type: 'ping' }); } catch {}
      }
    }, 15000);
  }

  function returnToCodeScreen() {
    clearPairingTimers();
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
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
  // Strict Screen-Only Capture & Full-Quality Encoding
  // ---------------------------------------------------------------------------

  function buildVideoCaptureConstraints(presetKey) {
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.full;
    if (preset.nativeResolution) {
      // Zero resolution cap: capture the exact native monitor resolution (1080p/1440p/4K/Retina)
      return {
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      };
    }
    return {
      width: { ideal: preset.width, max: preset.width },
      height: { ideal: preset.height, max: preset.height },
      frameRate: { ideal: preset.frameRate, max: preset.frameRate },
    };
  }

  async function captureScreenOnly() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      throw new Error('Screen sharing is unavailable on this URL. Open the HTTPS address instead.');
    }

    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: buildVideoCaptureConstraints(selectedPreset),
      audio: false,
    });

    // Strictly strip any unexpected audio tracks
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
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.full;
    try {
      if ('contentHint' in track) {
        track.contentHint = preset.contentHint;
      }
    } catch {}

    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      const enc = params.encodings[0];
      enc.maxBitrate = preset.maxBitrate;
      enc.maxFramerate = preset.frameRate;
      enc.scaleResolutionDownBy = 1.0; // Never downscale resolution
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params);
    } catch {
      // Fallback with minimal universally-supported fields
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
        params.encodings[0].maxBitrate = preset.maxBitrate;
        params.encodings[0].maxFramerate = preset.frameRate;
        await sender.setParameters(params);
      } catch {}
    }
  }

  async function applyLivePresetConstraints(track, presetKey) {
    if (!track || typeof track.applyConstraints !== 'function') return;
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.full;
    try {
      if (preset.nativeResolution) {
        await track.applyConstraints({
          frameRate: { ideal: preset.frameRate, max: preset.frameRate },
        });
      } else {
        await track.applyConstraints({
          width: { ideal: preset.width, max: preset.width },
          height: { ideal: preset.height, max: preset.height },
          frameRate: { ideal: preset.frameRate, max: preset.frameRate },
        });
      }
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
      try { peerDataConn.send(payload); } catch {}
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
      if (state === 'connected') {
        streamRetryCount = 0;
        clearTimeout(streamRetryTimer);
        if (videoSender && track) {
          applyEncodingParams(videoSender, track, selectedPreset);
        }
      } else if (state === 'failed') {
        metricState.textContent = 'Reconnecting…';
        scheduleStreamRetry('WebRTC connection failed');
      } else if (state === 'connecting') {
        metricState.textContent = 'Connecting';
      } else if (state === 'disconnected') {
        metricState.textContent = 'Unstable';
      }
    });
  }

  function scheduleStreamRetry(reason) {
    if (isIntentionalStop || !localStream || !pairedCode) return;
    if (mode !== 'cloud-peerjs') {
      showToast(`${reason}. Click Share Screen to retry.`);
      return;
    }
    if (streamRetryCount >= MAX_STREAM_RETRIES) {
      showToast(`${reason}. Click Share Screen to retry.`);
      return;
    }
    streamRetryCount += 1;
    clearTimeout(streamRetryTimer);
    showToast(`Connection blip — auto-retrying (${streamRetryCount}/${MAX_STREAM_RETRIES})…`);
    streamRetryTimer = setTimeout(() => {
      if (!isIntentionalStop && localStream && pairedCode && peer && peer.open) {
        initiatePeerMediaCall();
      }
    }, 1800);
  }

  function initiatePeerMediaCall() {
    if (!peer || !pairedCode || !localStream) return;
    const videoTrack = localStream.getVideoTracks()[0];
    if (!videoTrack) return;

    if (peerMediaCall) {
      const oldCall = peerMediaCall;
      peerMediaCall = null;
      try { oldCall.close(); } catch {}
    }

    const call = peer.call(`${PEER_PREFIX}${pairedCode}`, localStream);
    peerMediaCall = call;

    if (call && call.peerConnection) {
      const pcObj = call.peerConnection;
      videoSender = pcObj.getSenders().find((s) => s.track && s.track.kind === 'video') || null;
      bindConnectionStateMonitor(pcObj, videoTrack);
      // Apply high-quality bitrate & maintain-resolution strictly AFTER signaling stabilizes
      pcObj.addEventListener('signalingstatechange', () => {
        if (pcObj.signalingState === 'stable' && videoSender) {
          applyEncodingParams(videoSender, videoTrack, selectedPreset);
        }
      });
    }

    call.on('close', () => {
      if (peerMediaCall !== call) return;
      peerMediaCall = null;
      if (!isIntentionalStop && localStream) {
        scheduleStreamRetry('Stream closed');
      }
    });

    call.on('error', (err) => {
      if (peerMediaCall !== call || isIntentionalStop) return;
      console.error('[StageBeam] Media call error:', err);
      const errType = err && err.type ? err.type : '';
      if (errType === 'connection-closed') return;
      const detail = err && err.message ? err.message : 'Stream interrupted';
      scheduleStreamRetry(detail);
    });
  }

  function startStatsLoop() {
    stopStatsLoop();
    statsTimer = setInterval(async () => {
      const pcObj = getActivePeerConnection();
      if (!pcObj || !localStream) return;
      try {
        const stats = await pcObj.getStats();
        let codecName = '';
        let pairType = '';
        const codecMap = new Map();

        stats.forEach((report) => {
          if (report.type === 'codec' && report.mimeType) {
            codecMap.set(report.id, report.mimeType.replace('video/', '').toUpperCase());
          }
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
            const localCand = stats.get(report.localCandidateId);
            if (localCand && localCand.candidateType) {
              pairType = localCand.candidateType === 'relay' ? 'Relay' : 'Direct';
            }
          }
        });

        stats.forEach((report) => {
          if (report.type === 'outbound-rtp' && report.kind === 'video') {
            if (report.frameWidth && report.frameHeight) {
              metricRes.textContent = `${report.frameWidth}×${report.frameHeight}`;
            }
            if (typeof report.framesPerSecond === 'number') {
              metricFps.textContent = `${Math.round(report.framesPerSecond)} fps`;
            }
            if (report.codecId && codecMap.has(report.codecId)) {
              codecName = codecMap.get(report.codecId);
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

        if (codecName || pairType) {
          metricState.textContent = [codecName, pairType].filter(Boolean).join(' · ');
        }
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
  // MODE 1: Cloud PeerJS Signaling (Hardened Handshake + Clear Diagnostics)
  // ---------------------------------------------------------------------------

  function handlePeerGlobalError(err) {
    if (!err) return;
    if (err.type === 'peer-unavailable') {
      if (connectingCode) {
        clearPairingTimers();
        connectingCode = '';
        connectBtn.disabled = false;
        if (peerDataConn) {
          const oldConn = peerDataConn;
          peerDataConn = null;
          try { oldConn.close(); } catch {}
        }
        setCodeError(
          'No projector found for that code. Check the 6-digit code and keep the Projector page open.',
          false
        );
        setStatus('error', 'Projector not found');
      }
      return;
    }

    if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
      if (connectingCode) {
        clearPairingTimers();
        connectingCode = '';
        connectBtn.disabled = false;
        setCodeError(
          'Could not reach signaling server. Check your internet connection and retry.',
          false
        );
        setStatus('error', 'Signaling offline');
      }
    }
  }

  function ensurePeerInstance() {
    return new Promise((resolve, reject) => {
      if (peer && !peer.destroyed) {
        if (peer.open) {
          resolve(peer);
          return;
        }
        if (peer.disconnected) {
          try { peer.reconnect(); } catch {}
        }
      }

      if (typeof window.Peer !== 'function') {
        reject(new Error('Signaling library failed to load. Please refresh the page.'));
        return;
      }

      if (peer) {
        try { peer.destroy(); } catch {}
      }

      const host = (serverInfo && serverInfo.signalingHost) || '0.peerjs.com';
      const port = Number((serverInfo && serverInfo.signalingPort) || 443);
      const path = (serverInfo && serverInfo.signalingPath) || '/';

      peer = new window.Peer(undefined, {
        host,
        port,
        path,
        secure: true,
        pingInterval: 5000,
        config: rtcConfig,
      });

      const timer = setTimeout(() => {
        peer.off('open', onOpen);
        peer.off('error', onInitError);
        reject(new Error('Timed out connecting to signaling server. Check your internet and try again.'));
      }, 12000);

      const onOpen = () => {
        clearTimeout(timer);
        peer.off('error', onInitError);
        resolve(peer);
      };

      const onInitError = (err) => {
        if (err && err.type === 'peer-unavailable') return;
        clearTimeout(timer);
        peer.off('open', onOpen);
        reject(new Error('Could not connect to signaling server. Check your network and try again.'));
      };

      peer.once('open', onOpen);
      peer.on('error', onInitError);
      peer.on('error', handlePeerGlobalError);
    });
  }

  async function joinViaPeerJs(code, takeover, attempt = 0) {
    clearPairingTimers();
    setCodeError('', false);
    connectBtn.disabled = true;
    setStatus('waiting', attempt > 0 ? 'Retrying…' : 'Connecting…');
    connectingCode = code;

    try {
      const p = await ensurePeerInstance();
      if (peerDataConn) {
        try { peerDataConn.close(); } catch {}
        peerDataConn = null;
      }

      const targetId = `${PEER_PREFIX}${code}`;
      let dataChannelOpened = false;

      const conn = p.connect(targetId, {
        reliable: true,
        serialization: 'json',
        metadata: { takeover: Boolean(takeover) },
      });
      peerDataConn = conn;

      // Explicit hello handshake with retry eliminates race/dropped open events
      const sendHello = () => {
        if (peerDataConn === conn && conn.open && !pairedCode) {
          try {
            conn.send({ type: 'join-hello', takeover: Boolean(takeover) });
          } catch {}
        }
      };

      conn.on('open', () => {
        dataChannelOpened = true;
        sendHello();
        clearInterval(helloRetryTimer);
        helloRetryTimer = setInterval(sendHello, 1800);
      });

      conn.on('data', (msg) => {
        if (peerDataConn !== conn || !msg || typeof msg.type !== 'string') return;
        if (msg.type === 'joined') {
          enterPairedUI(msg.code || code);
        } else if (msg.type === 'join-error') {
          clearPairingTimers();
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

      conn.on('error', (err) => {
        console.error('[StageBeam] DataConnection error:', err);
        if (connectingCode !== code) return;
        const errType = (err && err.type) || 'unknown';
        const errMsg = (err && err.message) || '';

        if (errType === 'negotiation-failed' && attempt < 1) {
          clearPairingTimers();
          try { conn.close(); } catch {}
          peerDataConn = null;
          setStatus('waiting', 'Retrying connection…');
          setTimeout(() => {
            if (connectingCode === code && !pairedCode) {
              joinViaPeerJs(code, takeover, attempt + 1);
            }
          }, 900);
          return;
        }

        clearPairingTimers();
        connectingCode = '';
        connectBtn.disabled = false;
        if (errType === 'negotiation-failed') {
          setCodeError(
            'Direct connection blocked (negotiation-failed). Both PCs may be online, but your Wi-Fi, hotspot, VPN, or firewall blocked direct peer-to-peer WebRTC. Try the same Wi-Fi without VPN, or add free TURN credentials (TURN_URL, TURN_USERNAME, TURN_CREDENTIAL) in Vercel Settings.',
            false
          );
        } else {
          setCodeError(
            `Peer connection error (${errType})${errMsg ? ': ' + errMsg : ''}. Verify both PCs are online and retry.`,
            false
          );
        }
        setStatus('error', 'Pairing failed');
      });

      // Clear diagnostic timeout (18s instead of 9s)
      connectTimeoutTimer = setTimeout(() => {
        if (!pairedCode && connectingCode === code) {
          connectingCode = '';
          clearPairingTimers();
          connectBtn.disabled = false;
          try { conn.close(); } catch {}
          if (!dataChannelOpened) {
            setCodeError(
              'Reached signaling, but direct P2P was blocked by the network/firewall. Try using the same Wi-Fi/hotspot, or verify the code is still open on the Projector PC.',
              false
            );
          } else {
            setCodeError(
              'Projector connected but did not respond in time. Refresh the Projector page and retry.',
              false
            );
          }
          setStatus('error', 'Connection timed out');
        }
      }, 18000);
    } catch (err) {
      clearPairingTimers();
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
  // Start / Switch / Stop Sharing (Unified Full-Quality Pipeline)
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
    isIntentionalStop = false;
    streamRetryCount = 0;

    localStream = capture.stream;
    const videoTrack = capture.videoTrack;
    const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.full;
    attachTrackEndedListener(videoTrack);

    localPreview.srcObject = localStream;
    updateSharingUI(true);
    setStatus('live', 'Sharing screen');
    sendControlMessage({
      type: 'share-state',
      sharing: true,
      label: videoTrack.label || 'Screen',
      playoutDelaySec: preset.playoutDelaySec,
    });

    if (mode === 'local-ws') {
      localPc = new RTCPeerConnection(rtcConfig);
      localPc.onicecandidate = (event) => {
        if (event.candidate) {
          sendControlMessage({ type: 'signal', data: { type: 'ice', candidate: event.candidate } });
        }
      };
      bindConnectionStateMonitor(localPc, videoTrack);
      videoSender = localPc.addTrack(videoTrack, localStream);
      preferHighQualityVideoCodec(localPc);
      await applyEncodingParams(videoSender, videoTrack, selectedPreset);

      const offer = await localPc.createOffer({
        offerToReceiveAudio: false,
        offerToReceiveVideo: false,
      });
      const tunedOffer = {
        type: offer.type,
        sdp: enhanceVideoSdp(offer.sdp, preset),
      };
      await localPc.setLocalDescription(tunedOffer);
      sendControlMessage({ type: 'signal', data: { type: 'offer', sdp: localPc.localDescription } });
    } else {
      if (!peer || !pairedCode) {
        stopSharing({ notifyServer: false });
        showToast('Not paired with a projector.');
        return;
      }
      if (!peer.open && peer.disconnected) {
        try { peer.reconnect(); } catch {}
      }
      initiatePeerMediaCall();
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
    isIntentionalStop = true;
    clearTimeout(streamRetryTimer);
    streamRetryTimer = null;
    streamRetryCount = 0;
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
      const oldCall = peerMediaCall;
      peerMediaCall = null;
      try { oldCall.close(); } catch {}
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
    btn.addEventListener('click', async () => {
      selectedPreset = btn.dataset.preset;
      const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.full;
      qualityOptions.forEach((opt) => {
        const active = opt === btn;
        opt.classList.toggle('is-active', active);
        opt.setAttribute('aria-checked', String(active));
      });
      if (videoSender && localStream) {
        const track = localStream.getVideoTracks()[0];
        if (track) {
          await applyLivePresetConstraints(track, selectedPreset);
          await applyEncodingParams(videoSender, track, selectedPreset);
        }
        sendControlMessage({
          type: 'quality-profile',
          preset: selectedPreset,
          playoutDelaySec: preset.playoutDelaySec,
        });
        showToast(`Switched quality to ${preset.label}`);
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
    clearPairingTimers();
    clearInterval(keepaliveTimer);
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
    rtcConfig = buildRtcConfig(serverInfo);
    mode = serverInfo.mode === 'local-ws' ? 'local-ws' : 'cloud-peerjs';
    checkSecureContext(serverInfo);

    if (mode === 'local-ws') {
      ensureLocalWs();
    }
  }

  boot();
})();
