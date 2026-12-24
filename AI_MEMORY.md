# StageBeam — AI Project Memory & Full History

> Context handoff file for any AI assistant working on **StageBeam**.

## 1. What StageBeam Is
**StageBeam** is a free, zero-install, cloud-only web app that connects a distant **Control PC** (presenter/operator) to a **Projector PC** using a **6-digit pairing code** (or scannable QR code). **Only screen video is shared** (`getDisplayMedia({ video, audio: false })` — no camera, no microphone, no audio) and displayed in **edge-to-edge full screen** on the projector.

- **Creator:** OM Patil — https://om-patil.com · Support/Donate: https://om-patil.com/donate
- **Related Project:** OM PDF — https://om-pdf.netlify.app · Repo: https://github.com/omspradippatil/OM-pdf
- **GitHub Repo:** https://github.com/omspradippatil/stagebeam (`main` branch, auto-deploys to Vercel)
- **Live Production App:** https://stagebeam-mu.vercel.app
  - Landing page: `/`
  - Projector receiver (fullscreen + QR + code): `/projector`
  - Control PC sender (OTP code + transport + quality + preview): `/send` (alias `/control`)
  - Legal & status: `/privacy`, `/terms`, `/api/health`, `/api/info`, `/404`
- **Cloudflare Relay Worker:** `https://stagebeam-relay.omspradippatil.workers.dev`
  - WebSocket endpoint: `wss://stagebeam-relay.omspradippatil.workers.dev/ws?role=projector|sender&code=XXXXXX`
  - Health endpoint: `https://stagebeam-relay.omspradippatil.workers.dev/health`

## 2. Current Production Architecture (Cloud-Only Hybrid)
- **Frontend & Serverless APIs (Vercel):**
  - Static HTML/CSS/JS inside `public/` with `cleanUrls: true`, strict CSP, HSTS, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(), microphone=(), display-capture=(self)`, and `Cache-Control: public, max-age=0, must-revalidate` on JS/CSS to prevent version skew.
  - Serverless endpoints: `api/info.js` (returns `mode: 'hybrid-ws'`, `relayWsUrl`, STUN + optional `TURN_URL`/`TURN_USERNAME`/`TURN_CREDENTIAL` env vars) and `api/health.js`.
  - Bundled vendor script: `public/vendor/qrcode.js` (`qrcode-generator@2.0.4`).
- **Signaling & Relay Backend (Cloudflare Workers + SQLite Durable Objects):**
  - Source: `worker/src/index.js`, `worker/wrangler.toml`.
  - One `StageBeamRoom` Durable Object per 6-digit code.
  - Pairing happens 100% over WSS port 443 (works behind strict Wi-Fi, mobile hotspots, VPNs, AP isolation, and college/office firewalls).
  - Relays JSON signaling (`signal`, `share-state`, `blank-state`, `transport-mode`, `quality-profile`, `relay-codec`, `relay-keyframe`, `relay-ack`, `kick-sender`, `request-disconnect`) and binary screen frames ephemerally in memory — zero video storage.
- **Hybrid Video Delivery (Selectable in `/send` UI):**
  1. **`Auto (Hybrid)` *(default)*:** Tries **Direct P2P WebRTC** first (hardware H.264/VP9/AV1, DTLS-SRTP encrypted, native resolution). Automatically switches to **Cloud Relay** if P2P does not reach `connected` within 6s or fails.
  2. **`Direct P2P`:** Browser-to-browser encrypted WebRTC using Google + Cloudflare STUN (plus optional custom TURN env vars).
  3. **`Cloud Relay`:** Real **hardware-accelerated WebCodecs `H.264` Annex-B / `VP8` / `VP9` streaming** (`SBV1` 16-byte binary packets) over WSS port 443 (`VideoEncoder` → Durable Object → `VideoDecoder` → GPU `<canvas id="relayCanvas">`), achieving **30 fps (`Full Quality`) and 59 fps (`Full Ultra 60`) at 1920×1080** with automatic JPEG/WebP fallback for older browsers.
- **Quality Presets (live-switchable):**
  - `Full Quality` (default): Native res, 30 fps, up to 12 Mbps, `maintain-resolution`
  - `Full Ultra 60`: Native res, 60 fps, up to 20 Mbps, `maintain-resolution`
  - `Balanced 1080p`: 1080p, 30 fps, 6 Mbps
  - `Sharp Text`: 1080p, 15 fps, 3.5 Mbps (WebP 90% + static-frame diff skipping on JPEG fallback)

## 3. Complete Chat & Commit History
1. **Initial Prototype (BeamLink local WebSocket app):** Built zero-dep Node.js `server.js` (RFC 6455 WS + auto self-signed HTTPS cert) with 6-digit code pairing, screen-only capture, fullscreen projector stage, Wake Lock, and auto-hiding HUD. Fixed RFC 6455 `WS_GUID` (`258EAFA5-E914-47DA-95CA-C5AB0DC85B11`) and trailing `\r\n` bug in `101` upgrade response.
2. **Production Rebrand & Vercel Deployment (`79f0efb`, `0d5e9f9`):** Rebranded to **StageBeam**, added sticky responsive header, mobile nav drawer, multi-column footer, landing sections, `/privacy`, `/terms`, `/404`, PWA manifest, favicon, `robots.txt`, `sitemap.xml`, QR code pairing, security headers, serverless `/api/info` & `/api/health`, GitHub repo `omspradippatil/stagebeam`, and Vercel auto-deploy on `main`. Originally used PeerJS (`0.peerjs.com`) for cloud signaling.
3. **Full Quality & Handshake Hardening (`7c44ad9`):** Added 4 changeable native-resolution quality presets, `maintain-resolution`, `scaleResolutionDownBy: 1.0`, `playoutDelayHint` buffer hints, and `join-hello` handshake retries.
4. **Stream Interruption Fix (`4080e5b`):** Removed unsafe SDP `a=fmtp:` bitrate mutations and concurrent `setCodecPreferences` races that caused PeerJS `negotiation-failed` errors; moved `sender.setParameters()` to fire strictly after `signalingState === 'stable'`. Added automatic stream retry and real error reporting.
5. **Cache-Busting & ICE Stall Fixes (`4d10c82`, `49ce4b7`, `635de6a`):**
   - Fixed 1-hour JS cache skew (`max-age=3600` → `max-age=0, must-revalidate` + `?v=` query busting) that caused `"Could not reach that projector"` between mismatched `v1`/`v2` tabs.
   - Removed `iceCandidatePoolSize: 8` / `bundlePolicy: 'max-bundle'` / `rtcpMuxPolicy: 'require'` after Chrome `getStats()` proved they stalled secondary MediaConnection ICE checks at `0.0 Mbps`.
   - Proved PeerJS's legacy `turn:eu-0/us-0.turn.peerjs.com` relays returned `701` DNS errors; removed them and exposed exact `negotiation-failed` diagnostics.
6. **Hybrid P2P + Cloudflare Durable Object WSS Relay (`1dc1db0`, `11a5037`):** Replaced PeerJS completely with our own **Cloudflare Worker + SQLite Durable Object** (`stagebeam-relay`), deleted unused `peerjs.min.js`, added `Auto (Hybrid)` / `Direct P2P` / `Cloud Relay` mode switching, and fixed `relayCanvas` visibility during live P2P → Relay switches. Verified live `1920×1080` on both paths.
7. **Black Screen Fix (`1bde3c6`):** Fixed silent dropping of >980 KB detailed desktop/Retina frames in Cloud Relay via `encodeSafeRelayFrame()` adaptive scaling/WebP→JPEG fallback under 920 KB, added magic-byte MIME detection, and waited to hide the standby screen until real decoded pixels painted on `#remoteVideo` / `#relayCanvas`. Pixel-verified non-black `#22c55e` green target on both P2P (`2880×1800`) and Relay (`1920×1200`).
8. **Cloud-Only Cleanup & Relay Speed Boost (`ba60b8f`):** Deleted `server.js` and `certs/`, removed all `local-ws` fallback code (−925 lines), added `OffscreenCanvas` JPEG encoding + 2-frame pipelining + `desynchronized: true` canvas (boosting JPEG relay from `3 fps` → `10–11 fps`).
9. **WebCodecs 30–60 fps Cloud Relay (`d48fb2d`):** Added hardware-accelerated **WebCodecs `H.264` Annex-B / `VP8` / `VP9`** streaming over Cloudflare WSS port 443 (`relay-codec` / `relay-keyframe` + `SBV1` binary packets). Benchmarked live in Chrome:
   - Cloud Relay `Full Quality`: `1920×1080` · **`30 fps`** · `0.3 Mbps` · `H264 · Relay`
   - Cloud Relay `Full Ultra 60`: `1920×1080` · **`59 fps`** · `0.5 Mbps` · `H264 · Relay`
   - Direct P2P `Full Ultra 60`: `1920×1080` · **`55 fps`** · `0.5 Mbps` · `H264 · Direct`
10. **Creator Links & AI Memory:** Added OM Patil links (`om-patil.com`, `OM PDF` live app & GitHub repo, `Support / Donate` at `om-patil.com/donate`, GitHub, LinkedIn, Email) to the footer across all pages, plus this `AI_MEMORY.md`.

## 4. Key Engineering Rules & Gotchas
- **Never** add `iceCandidatePoolSize`, `bundlePolicy: 'max-bundle'`, or `rtcpMuxPolicy: 'require'` to `RTCPeerConnection` config — causes Chrome ICE stall regressions in multi-connection setups.
- **Never** mutate SDP `a=fmtp:` lines blindly with `x-google-min-bitrate`.
- **Keep `Cache-Control: public, max-age=0, must-revalidate`** on `common.js`, `projector.js`, `send.js`, and `styles.css` in `vercel.json` to avoid cross-tab version skew.
- **Keep `worker/` in `.vercelignore`** so Vercel ignores Cloudflare Worker config; deploy worker changes separately via `cd worker && wrangler deploy`.
- **Strict screen-only guarantee:** Always keep `audio: false`, strip any unexpected audio tracks on sender, and keep `<video id="remoteVideo" muted>`.
- **Cloudflare Durable Object max single WS message:** Keep every binary packet under `~950 KB`.
