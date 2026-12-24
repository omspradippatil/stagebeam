(() => {
  'use strict';

  const {
    QUALITY_PRESETS,
    fetchServerInfo,
    buildRtcConfig,
    buildWsUrl,
    preferHighQualityVideoCodec,
    encodeRelayFrame,
    encodeWebCodecsPacket,
    bytesToBase64,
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

  const transportPills = Array.from(document.querySelectorAll('.transport-pill'));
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
  let serverInfo = null;
  let rtcConfig = null;
  let ws = null;
  let pingTimer = null;
  let pairedCode = '';
  let transportPref = 'auto'; // 'auto' | 'p2p' | 'relay'
  let activeTransport = 'p2p'; // 'p2p' | 'relay'
  let selectedPreset = 'full';
  let localStream = null;
  let pc = null;
  let videoSender = null;
  let pendingCandidates = [];
  let p2pFallbackTimer = null;
  let isBlanked = false;
  let isIntentionalStop = false;
  let intentionalDisconnect = false;
  let toastTimer = null;

  // P2P Stats
  let statsTimer = null;
  let lastBytesSent = 0;
  let lastStatsTime = 0;

  // WebCodecs H.264/VP9/VP8 30-60fps Relay Encoder State
  let wcEncoder = null;
  let wcLoopTimer = null;
  let wcRvfcHandle = null;
  let wcForceKey = true;
  let wcFrameIndex = 0;
  let wcActiveCodecLabel = 'H264';
  let wcUsingWebCodecs = false;
  let wcStartTimeMs = 0;
  const MAX_RELAY_IN_FLIGHT = 2;
  let relayActive = false;
  let relayTimer = null;
  let relaySeq = 0;
  let relayInFlightCount = 0;
  let relayAckTimer = null;
  let relayBytesWindow = 0;
  let relayFramesWindow = 0;
  let relayWindowStart = 0;
  let hasOffscreen = typeof OffscreenCanvas !== 'undefined';
  let relayCanvas = hasOffscreen ? new OffscreenCanvas(1280, 720) : document.createElement('canvas');
  let relayCtx = relayCanvas.getContext('2d', { alpha: false });
  let diffCanvas = document.createElement('canvas');
  diffCanvas.width = 32;
  diffCanvas.height = 18;
  let diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });
  let prevDiffData = null;

  // ---------------------------------------------------------------------------
  // UI Helpers
  // ---------------------------------------------------------------------------

  function showToast(message) {
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2800);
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
    digitInputs.forEach((input, idx) => { input.value = clean[idx] || ''; });
    digitInputs[Math.min(clean.length, 5)].focus();
  }

  function formatCode(code) {
    if (!code || code.length !== 6) return '--- – ---';
    return `${code.slice(0, 3)} – ${code.slice(3)}`;
  }

  function sendJson(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function enterPairedUI(code) {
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
    pairedCode = '';
    connectBtn.disabled = false;
    connectCard.classList.remove('is-hidden');
    controlCard.classList.add('is-hidden');
    setStatus('', 'Not connected');
    digitInputs[0].focus();
  }

  function checkSecureContext() {
    const hasDisplayMedia = Boolean(
      navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'
    );
    if (window.isSecureContext && hasDisplayMedia) return;
    insecureBanner.classList.remove('is-hidden');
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
    if (isBlanked) {
      previewPillText.textContent = 'PROJECTOR BLANKED';
      if (localStream) setStatus('waiting', 'Screen blanked');
    } else if (activeTransport === 'relay') {
      previewPillText.textContent = 'LIVE · CLOUD RELAY';
      if (localStream) setStatus('live', 'Sharing (Cloud Relay)');
    } else {
      previewPillText.textContent = 'LIVE · DIRECT P2P';
      if (localStream) setStatus('live', 'Sharing (Direct P2P)');
    }
  }

  // ---------------------------------------------------------------------------
  // WSS Pairing & Signaling Connection (Port 443 — Never Blocked by NAT)
  // ---------------------------------------------------------------------------

  function connectAndJoin(code, takeover) {
    clearInterval(pingTimer);
    intentionalDisconnect = false;
    setCodeError('', false);
    connectBtn.disabled = true;
    setStatus('waiting', 'Connecting…');

    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }

    const url = buildWsUrl(serverInfo, 'sender', code, takeover);
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      pingTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          sendJson({ type: 'ping' });
        }
      }, 20000);
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      switch (msg.type) {
        case 'joined':
          enterPairedUI(msg.code || code);
          break;

        case 'join-error':
          intentionalDisconnect = true;
          connectBtn.disabled = false;
          setCodeError(msg.message || 'Could not connect to projector.', Boolean(msg.inUse));
          setStatus('error', 'Pairing failed');
          break;

        case 'signal':
          handleWebRtcSignal(msg.data).catch((e) => console.error('[StageBeam]', e));
          break;

        case 'relay-ack':
          if (relayActive) {
            relayInFlightCount = Math.max(0, relayInFlightCount - 1);
            if (relayInFlightCount === 0) clearTimeout(relayAckTimer);
          }
          break;

        case 'relay-keyframe':
          if (wcEncoder && wcUsingWebCodecs) {
            wcForceKey = true;
          }
          break;

        case 'peer-left':
          intentionalDisconnect = true;
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          showToast('Projector disconnected or changed its code.');
          break;

        case 'replaced':
          intentionalDisconnect = true;
          stopSharing({ notifyServer: false });
          returnToCodeScreen();
          setCodeError(msg.message || 'Another control PC took over this projector.', false);
          break;

        default:
          break;
      }
    });

    ws.addEventListener('error', () => {
      if (!pairedCode) {
        connectBtn.disabled = false;
        setCodeError('Could not reach signaling relay. Check your internet connection and retry.', false);
        setStatus('error', 'Connection error');
      }
    });

    ws.addEventListener('close', () => {
      clearInterval(pingTimer);
      if (!intentionalDisconnect && pairedCode) {
        stopSharing({ notifyServer: false });
        returnToCodeScreen();
        showToast('Connection to projector closed.');
      } else if (!intentionalDisconnect && !pairedCode && connectBtn.disabled) {
        connectBtn.disabled = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Strict Screen-Only Capture
  // ---------------------------------------------------------------------------

  function buildVideoConstraints(presetKey) {
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.full;
    if (preset.nativeResolution) {
      return { frameRate: { ideal: preset.frameRate, max: preset.frameRate } };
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
      video: buildVideoConstraints(selectedPreset),
      audio: false,
    });
    stream.getAudioTracks().forEach((track) => {
      track.stop();
      stream.removeTrack(track);
    });
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) throw new Error('No screen video track was selected.');
    return { stream, videoTrack };
  }

  async function applyEncodingParams(sender, track, presetKey) {
    const preset = QUALITY_PRESETS[presetKey] || QUALITY_PRESETS.full;
    try {
      if ('contentHint' in track) track.contentHint = preset.contentHint;
    } catch {}
    if (!sender || typeof sender.getParameters !== 'function') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = preset.maxBitrate;
      params.encodings[0].maxFramerate = preset.frameRate;
      params.encodings[0].scaleResolutionDownBy = 1.0;
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params);
    } catch {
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
    try {
      await track.applyConstraints(buildVideoConstraints(presetKey));
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // FAST PATH: Direct P2P WebRTC (with automatic fallback to Cloud Relay)
  // ---------------------------------------------------------------------------

  function closePeerConnection() {
    clearTimeout(p2pFallbackTimer);
    p2pFallbackTimer = null;
    stopStatsLoop();
    pendingCandidates = [];
    videoSender = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      try { pc.close(); } catch {}
      pc = null;
    }
  }

  async function startP2PStream(videoTrack) {
    stopRelayStream();
    closePeerConnection();
    activeTransport = 'p2p';
    updateBlankUI();
    metricState.textContent = 'Trying P2P…';

    const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.full;
    sendJson({
      type: 'transport-mode',
      transport: 'p2p',
    });
    sendJson({
      type: 'share-state',
      sharing: true,
      transport: 'p2p',
      label: videoTrack.label || 'Screen',
      playoutDelaySec: preset.playoutDelaySec,
    });

    pc = new RTCPeerConnection(rtcConfig);
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendJson({ type: 'signal', data: { type: 'ice', candidate: event.candidate } });
      }
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        clearTimeout(p2pFallbackTimer);
        p2pFallbackTimer = null;
        if (videoSender && videoTrack) {
          applyEncodingParams(videoSender, videoTrack, selectedPreset);
        }
        startStatsLoop();
      } else if (st === 'failed') {
        if (!isIntentionalStop && transportPref === 'auto') {
          showToast('Direct P2P blocked — switching to Cloud Relay…');
          startRelayStream();
        } else {
          metricState.textContent = 'P2P Failed';
          showToast('Direct P2P blocked. Switch mode to Auto or Cloud Relay.');
        }
      } else if (st === 'disconnected') {
        metricState.textContent = 'Unstable';
      }
    };

    videoSender = pc.addTrack(videoTrack, localStream);
    preferHighQualityVideoCodec(pc);
    await applyEncodingParams(videoSender, videoTrack, selectedPreset);

    const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
    await pc.setLocalDescription(offer);
    sendJson({ type: 'signal', data: { type: 'offer', sdp: pc.localDescription } });

    // Auto (Hybrid): if P2P doesn't connect within 6s, seamlessly fall back to WSS Relay
    if (transportPref === 'auto') {
      p2pFallbackTimer = setTimeout(() => {
        if (
          !isIntentionalStop &&
          localStream &&
          activeTransport === 'p2p' &&
          (!pc || pc.connectionState !== 'connected')
        ) {
          showToast('Direct P2P blocked — auto-switched to Cloud Relay');
          startRelayStream();
        }
      }, 6000);
    }
  }

  async function handleWebRtcSignal(data) {
    if (!pc || !data || !data.type) return;
    if (data.type === 'answer') {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      while (pendingCandidates.length > 0) {
        try { await pc.addIceCandidate(pendingCandidates.shift()); } catch {}
      }
    } else if (data.type === 'ice' && data.candidate) {
      if (pc.remoteDescription) {
        try { await pc.addIceCandidate(data.candidate); } catch {}
      } else {
        pendingCandidates.push(data.candidate);
      }
    }
  }

  function stopStatsLoop() {
    clearInterval(statsTimer);
    statsTimer = null;
    lastBytesSent = 0;
    lastStatsTime = 0;
  }

  function startStatsLoop() {
    stopStatsLoop();
    statsTimer = setInterval(async () => {
      if (!pc || activeTransport !== 'p2p' || !localStream) return;
      try {
        const stats = await pc.getStats();
        const codecMap = new Map();
        let codecName = '';
        let pairType = 'Direct';

        stats.forEach((report) => {
          if (report.type === 'codec' && report.mimeType) {
            codecMap.set(report.id, report.mimeType.replace('video/', '').toUpperCase());
          }
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
            const loc = stats.get(report.localCandidateId);
            if (loc && loc.candidateType === 'relay') pairType = 'TURN';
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
            if (lastStatsTime && typeof report.bytesSent === 'number') {
              const dt = (report.timestamp - lastStatsTime) / 1000;
              if (dt > 0) {
                const mbps = ((report.bytesSent - lastBytesSent) * 8) / dt / 1_000_000;
                metricBitrate.textContent = `${mbps.toFixed(1)} Mbps`;
              }
            }
            lastBytesSent = report.bytesSent || 0;
            lastStatsTime = report.timestamp;
          }
        });

        metricState.textContent = [codecName, pairType].filter(Boolean).join(' · ') || 'P2P';
      } catch {}
    }, 1000);
  }

  // ---------------------------------------------------------------------------
  // FALLBACK PATH: WSS Binary Frame Relay (Works Through ANY Firewall/Hotspot/VPN)
  // ---------------------------------------------------------------------------

  function stopRelayStream() {
    relayActive = false;
    relayInFlightCount = 0;
    prevDiffData = null;
    wcUsingWebCodecs = false;
    clearTimeout(relayTimer);
    clearTimeout(relayAckTimer);
    clearInterval(wcLoopTimer);
    if (wcRvfcHandle !== null && typeof localPreview.cancelVideoFrameCallback === 'function') {
      try { localPreview.cancelVideoFrameCallback(wcRvfcHandle); } catch {}
    }
    wcRvfcHandle = null;
    wcLoopTimer = null;
    relayTimer = null;
    relayAckTimer = null;
    if (wcEncoder) {
      try {
        if (wcEncoder.state !== 'closed') wcEncoder.close();
      } catch {}
      wcEncoder = null;
    }
  }

  function hasFrameChanged() {
    diffCtx.drawImage(localPreview, 0, 0, 32, 18);
    const data = diffCtx.getImageData(0, 0, 32, 18).data;
    if (!prevDiffData) {
      prevDiffData = new Uint8ClampedArray(data);
      return true;
    }
    let changed = 0;
    for (let i = 0; i < data.length; i += 4) {
      const diff =
        Math.abs(data[i] - prevDiffData[i]) +
        Math.abs(data[i + 1] - prevDiffData[i + 1]) +
        Math.abs(data[i + 2] - prevDiffData[i + 2]);
      if (diff > 18) changed++;
    }
    if (changed > 3) {
      prevDiffData.set(data);
      return true;
    }
    return false;
  }

  function encodeCanvasBlob(type, quality) {
    if (hasOffscreen && typeof relayCanvas.convertToBlob === 'function') {
      return relayCanvas.convertToBlob({ type, quality });
    }
    return new Promise((resolve) => relayCanvas.toBlob(resolve, type, quality));
  }

  /**
   * Fast hardware-friendly frame encoder (JPEG for smooth FPS, WebP for Sharp Text).
   * Always fits safely under Cloudflare Durable Object's 1 MB WebSocket frame cap.
   */
  async function encodeSafeRelayFrame(sourceVideo, preset) {
    const srcW = sourceVideo.videoWidth;
    const srcH = sourceVideo.videoHeight;
    if (!srcW || !srcH) return null;

    const MAX_BYTES = 920 * 1024;
    const maxWidth = preset.relayMaxWidth || 1920;
    const baseScale = srcW > maxWidth ? maxWidth / srcW : 1.0;
    const primaryType = preset.relayMime || 'image/jpeg';
    const primaryQuality = preset.relayQuality || 0.82;

    const attempts = [
      { scale: baseScale, type: primaryType, quality: primaryQuality },
      { scale: baseScale, type: 'image/jpeg', quality: 0.65 },
      { scale: baseScale * 0.78, type: 'image/jpeg', quality: 0.66 },
      { scale: baseScale * 0.6, type: 'image/jpeg', quality: 0.6 },
    ];

    for (const step of attempts) {
      const w = Math.max(320, Math.round(srcW * step.scale));
      const h = Math.max(180, Math.round(srcH * step.scale));
      if (relayCanvas.width !== w || relayCanvas.height !== h) {
        relayCanvas.width = w;
        relayCanvas.height = h;
      }
      relayCtx.imageSmoothingEnabled = true;
      relayCtx.imageSmoothingQuality = 'high';
      relayCtx.drawImage(sourceVideo, 0, 0, w, h);

      let blob;
      try {
        blob = await encodeCanvasBlob(step.type, step.quality);
      } catch {
        hasOffscreen = false;
        relayCanvas = document.createElement('canvas');
        relayCtx = relayCanvas.getContext('2d', { alpha: false });
        relayCanvas.width = w;
        relayCanvas.height = h;
        relayCtx.drawImage(sourceVideo, 0, 0, w, h);
        blob = await new Promise((resolve) => relayCanvas.toBlob(resolve, 'image/jpeg', step.quality));
      }

      if (blob && blob.size > 0 && blob.size <= MAX_BYTES) {
        return { blob, w, h };
      }
    }

    return null;
  }

  async function pickWebCodecsConfig(width, height, fps, bitrate) {
    if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') {
      return null;
    }
    const candidates = [
      { codec: 'avc1.42002a', avc: { format: 'annexb' }, label: 'H264' },
      { codec: 'avc1.4d002a', avc: { format: 'annexb' }, label: 'H264' },
      { codec: 'vp8', label: 'VP8' },
      { codec: 'vp09.00.41.08', label: 'VP9' },
    ];
    for (const hw of ['prefer-hardware', 'no-preference']) {
      for (const c of candidates) {
        const cfg = {
          codec: c.codec,
          width,
          height,
          bitrate,
          framerate: fps,
          latencyMode: 'realtime',
          hardwareAcceleration: hw,
        };
        if (c.avc) cfg.avc = c.avc;
        try {
          const support = await VideoEncoder.isConfigSupported(cfg);
          if (support && support.supported) {
            return { config: support.config || cfg, label: c.label };
          }
        } catch {}
      }
    }
    return null;
  }

  async function tryStartWebCodecsRelay() {
    if (typeof VideoEncoder === 'undefined' || !localStream || !ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    // Wait briefly for videoWidth/Height to populate
    let wait = 0;
    while ((!localPreview.videoWidth || !localPreview.videoHeight) && wait < 20) {
      await new Promise((r) => setTimeout(r, 50));
      wait++;
    }
    const srcW = localPreview.videoWidth;
    const srcH = localPreview.videoHeight;
    if (!srcW || !srcH) return false;

    const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.full;
    // Ensure even dimensions required by H.264 encoders
    const width = srcW % 2 === 0 ? srcW : srcW - 1;
    const height = srcH % 2 === 0 ? srcH : srcH - 1;
    const fps = preset.frameRate || 30;
    const bitrate = Math.min(preset.maxBitrate || 6_000_000, 6_000_000);

    const chosen = await pickWebCodecsConfig(width, height, fps, bitrate);
    if (!chosen || !relayActive) return false;

    wcActiveCodecLabel = chosen.label;
    wcUsingWebCodecs = true;
    wcForceKey = true;
    wcFrameIndex = 0;
    wcStartTimeMs = performance.now();
    let sentCodecHeader = false;
    let firstDesc = null;

    wcEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        if (!relayActive || !ws || ws.readyState !== WebSocket.OPEN) return;

        if (!sentCodecHeader) {
          if (meta && meta.decoderConfig && meta.decoderConfig.description) {
            firstDesc = bytesToBase64(meta.decoderConfig.description);
          }
          sendJson({
            type: 'relay-codec',
            codec: chosen.config.codec,
            width,
            height,
            description: firstDesc,
          });
          sentCodecHeader = true;
        }

        // Protect Durable Object 1MB message limit & prevent socket backlog lag
        if (chunk.byteLength > 950 * 1024) return;
        if (ws.bufferedAmount > 1_200_000 && chunk.type !== 'key') {
          wcForceKey = true;
          return;
        }

        const raw = new Uint8Array(chunk.byteLength);
        chunk.copyTo(raw);
        const packet = encodeWebCodecsPacket(chunk.type === 'key', chunk.timestamp, raw);
        ws.send(packet);

        relayBytesWindow += packet.byteLength;
        relayFramesWindow += 1;
        const now = performance.now();
        const dt = (now - relayWindowStart) / 1000;
        if (dt >= 0.75) {
          metricRes.textContent = `${width}×${height}`;
          metricFps.textContent = `${Math.round(relayFramesWindow / dt)} fps`;
          metricBitrate.textContent = `${((relayBytesWindow * 8) / dt / 1_000_000).toFixed(1)} Mbps`;
          metricState.textContent = `${wcActiveCodecLabel} · Relay`;
          relayBytesWindow = 0;
          relayFramesWindow = 0;
          relayWindowStart = now;
        }
      },
      error: (err) => {
        console.error('[StageBeam] VideoEncoder error, falling back to JPEG relay:', err);
        stopRelayStream();
        if (localStream && !isIntentionalStop) {
          startJpegRelayFallback();
        }
      },
    });

    try {
      wcEncoder.configure(chosen.config);
    } catch {
      wcEncoder = null;
      wcUsingWebCodecs = false;
      return false;
    }

    const encodeCurrentFrame = () => {
      if (!relayActive || !wcUsingWebCodecs || !wcEncoder || wcEncoder.state !== 'configured') return;
      if (localPreview.readyState < 2 || !localPreview.videoWidth) return;
      if (wcEncoder.encodeQueueSize > 3) return; // Drop instead of building delay!

      const tsUs = Math.round((performance.now() - wcStartTimeMs) * 1000);
      const keyEveryFrames = Math.max(30, fps * 2);
      const isKey = wcForceKey || (wcFrameIndex % keyEveryFrames === 0);
      wcForceKey = false;
      wcFrameIndex += 1;

      try {
        const frame = new VideoFrame(localPreview, { timestamp: tsUs });
        wcEncoder.encode(frame, { keyFrame: isKey });
        frame.close();
      } catch {
        // Ignore transient frame error
      }
    };

    const intervalMs = Math.max(16, Math.round(1000 / fps));
    wcLoopTimer = setInterval(encodeCurrentFrame, intervalMs);
    metricState.textContent = `${wcActiveCodecLabel} · Relay`;
    return true;
  }

  async function startRelayStream() {
    if (!localStream || !ws || ws.readyState !== WebSocket.OPEN) return;
    closePeerConnection();
    stopRelayStream();

    activeTransport = 'relay';
    relayActive = true;
    relaySeq = 0;
    relayInFlightCount = 0;
    relayBytesWindow = 0;
    relayFramesWindow = 0;
    relayWindowStart = performance.now();
    prevDiffData = null;

    updateBlankUI();
    sendJson({ type: 'transport-mode', transport: 'relay' });
    sendJson({ type: 'share-state', sharing: true, transport: 'relay' });

    const startedWc = await tryStartWebCodecsRelay();
    if (!startedWc && relayActive && localStream && !isIntentionalStop) {
      startJpegRelayFallback();
    }
  }

  function startJpegRelayFallback() {
    if (!localStream || !ws || ws.readyState !== WebSocket.OPEN) return;
    activeTransport = 'relay';
    relayActive = true;
    metricState.textContent = 'JPEG · Relay';

    const pumpFrame = async () => {
      if (!relayActive || !localStream || isIntentionalStop) return;
      const preset = QUALITY_PRESETS[selectedPreset] || QUALITY_PRESETS.full;
      const targetInterval = Math.round(1000 / (preset.relayFps || 18));
      const frameStart = performance.now();

      if (localPreview.paused && localStream) {
        localPreview.play().catch(() => {});
      }

      if (
        relayInFlightCount < MAX_RELAY_IN_FLIGHT &&
        ws &&
        ws.readyState === WebSocket.OPEN &&
        ws.bufferedAmount < 768 * 1024 &&
        localPreview.readyState >= 2 &&
        localPreview.videoWidth > 0 &&
        localPreview.videoHeight > 0
      ) {
        if (!preset.relaySkipStatic || hasFrameChanged()) {
          const encoded = await encodeSafeRelayFrame(localPreview, preset);
          if (encoded && relayActive && ws.readyState === WebSocket.OPEN) {
            const bytes = new Uint8Array(await encoded.blob.arrayBuffer());
            relaySeq += 1;
            const packet = encodeRelayFrame(relaySeq, encoded.w, encoded.h, bytes);
            relayInFlightCount += 1;
            clearTimeout(relayAckTimer);
            relayAckTimer = setTimeout(() => { relayInFlightCount = 0; }, 1600);
            ws.send(packet);

            const codecTag = encoded.blob.type === 'image/webp' ? 'WebP' : 'JPEG';
            relayBytesWindow += packet.byteLength;
            relayFramesWindow += 1;
            const now = performance.now();
            const dt = (now - relayWindowStart) / 1000;
            if (dt >= 0.8 || relaySeq === 1) {
              const safeDt = Math.max(dt, 0.15);
              metricRes.textContent = `${encoded.w}×${encoded.h}`;
              metricFps.textContent = `${Math.max(1, Math.round(relayFramesWindow / safeDt))} fps`;
              metricBitrate.textContent = `${((relayBytesWindow * 8) / safeDt / 1_000_000).toFixed(1)} Mbps`;
              metricState.textContent = `${codecTag} · Relay`;
              if (dt >= 0.8) {
                relayBytesWindow = 0;
                relayFramesWindow = 0;
                relayWindowStart = now;
              }
            }
          }
        }
      }

      if (relayActive) {
        const elapsed = performance.now() - frameStart;
        const delay = Math.max(4, targetInterval - elapsed);
        relayTimer = setTimeout(pumpFrame, delay);
      }
    };

    pumpFrame();
  }

  // ---------------------------------------------------------------------------
  // Start / Switch / Stop Sharing Controls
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

    localStream = capture.stream;
    const videoTrack = capture.videoTrack;
    videoTrack.addEventListener('ended', () => {
      if (localStream && localStream.getVideoTracks()[0] === videoTrack) {
        stopSharing({ notifyServer: true });
      }
    });

    localPreview.srcObject = localStream;
    await localPreview.play().catch(() => {});
    updateSharingUI(true);

    if (transportPref === 'relay') {
      startRelayStream();
    } else {
      await startP2PStream(videoTrack);
    }
  }

  async function switchScreen() {
    if (!localStream) return startSharing();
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
    newTrack.addEventListener('ended', () => {
      if (localStream && localStream.getVideoTracks()[0] === newTrack) {
        stopSharing({ notifyServer: true });
      }
    });

    if (activeTransport === 'p2p' && videoSender) {
      await videoSender.replaceTrack(newTrack);
      await applyEncodingParams(videoSender, newTrack, selectedPreset);
    }

    localPreview.srcObject = localStream;
    await localPreview.play().catch(() => {});
    prevDiffData = null;
    oldStream.getTracks().forEach((t) => t.stop());
    showToast('Switched shared screen');
  }

  function stopSharing({ notifyServer = true } = {}) {
    isIntentionalStop = true;
    stopRelayStream();
    closePeerConnection();
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }
    updateSharingUI(false);
    if (pairedCode) setStatus('connected', 'Connected to projector');
    if (notifyServer) sendJson({ type: 'share-state', sharing: false });
  }

  function toggleBlank() {
    if (!localStream) return;
    isBlanked = !isBlanked;
    updateBlankUI();
    sendJson({ type: 'blank-state', blanked: isBlanked });
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------

  digitInputs.forEach((input, idx) => {
    input.addEventListener('input', (e) => {
      setCodeError('', false);
      const raw = e.target.value.replace(/\D/g, '');
      if (raw.length > 1) { fillCodeInputs(raw); return; }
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
      const digits = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '');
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
    connectAndJoin(code, false);
  });

  takeoverBtn.addEventListener('click', () => {
    const code = getEnteredCode();
    if (code.length === 6) connectAndJoin(code, true);
  });

  transportPills.forEach((pill) => {
    pill.addEventListener('click', async () => {
      transportPref = pill.dataset.transport;
      transportPills.forEach((p) => {
        const active = p === pill;
        p.classList.toggle('is-active', active);
        p.setAttribute('aria-checked', String(active));
      });
      if (localStream) {
        const videoTrack = localStream.getVideoTracks()[0];
        if (transportPref === 'relay' && activeTransport !== 'relay') {
          startRelayStream();
          showToast('Switched to Cloud Relay (firewall-safe)');
        } else if (transportPref === 'p2p' && activeTransport !== 'p2p' && videoTrack) {
          await startP2PStream(videoTrack);
          showToast('Switched to Direct P2P WebRTC');
        }
      }
    });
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
      if (localStream) {
        const track = localStream.getVideoTracks()[0];
        if (track) await applyLivePresetConstraints(track, selectedPreset);
        if (activeTransport === 'p2p' && videoSender && track) {
          await applyEncodingParams(videoSender, track, selectedPreset);
        } else if (activeTransport === 'relay' && wcUsingWebCodecs) {
          startRelayStream();
        }
        sendJson({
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
    intentionalDisconnect = true;
    stopSharing({ notifyServer: true });
    sendJson({ type: 'request-disconnect' });
    if (ws) { try { ws.close(); } catch {} ws = null; }
    returnToCodeScreen();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.key === 'b' || e.key === 'B') && localStream && document.activeElement.tagName !== 'INPUT') {
      toggleBlank();
    }
  });

  window.addEventListener('beforeunload', () => {
    intentionalDisconnect = true;
    stopSharing({ notifyServer: true });
    if (ws) { try { ws.close(); } catch {} }
  });

  async function boot() {
    const prefill = new URLSearchParams(location.search).get('code');
    if (prefill) fillCodeInputs(prefill);
    else digitInputs[0].focus();

    serverInfo = await fetchServerInfo();
    rtcConfig = buildRtcConfig(serverInfo);
    checkSecureContext(serverInfo);
  }

  boot();
})();
