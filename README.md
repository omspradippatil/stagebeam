# StageBeam — Wireless Projector Screen Casting

StageBeam connects a distant **Control PC** to a **Projector PC** using a **6-digit code** (or QR code). **Only screen video is shared** (no camera, no microphone, no audio) and displayed in **full screen** on the projector.

- **Live App:** https://stagebeam-mu.vercel.app
- **Projector Screen:** https://stagebeam-mu.vercel.app/projector
- **Control PC:** https://stagebeam-mu.vercel.app/send
- **Repository:** https://github.com/omspradippatil/stagebeam

## Architecture

StageBeam runs in two automatic modes:
- **Cloud Mode (Vercel / HTTPS):** Static frontend + serverless `/api/info` & `/api/health` + bundled **PeerJS (`wss://0.peerjs.com`)** signaling + direct encrypted WebRTC (DTLS-SRTP) P2P video streaming. Zero database or server maintenance required.
- **Local Offline Mode (`node server.js`):** Zero-dependency Node.js server with built-in RFC 6455 WebSocket signaling and automatic local SAN HTTPS certificate generation via `openssl`.

## Production Deployment (Vercel Auto-Deploy)

The `main` branch of `omspradippatil/stagebeam` is connected to Vercel for automatic production deployments on every push. Pull requests automatically receive preview deployments.

Manual deploy (if ever needed):

```bash
vercel --prod
```

Security headers (HSTS, CSP, `X-Frame-Options: DENY`, `Permissions-Policy` denying camera/mic/geolocation), `cleanUrls`, PWA manifest, favicon, `robots.txt`, `sitemap.xml`, Privacy Policy (`/privacy`), Terms of Use (`/terms`), and custom `404.html` are pre-configured in `vercel.json`.

## Local Offline Mode

```bash
node server.js
```
- **Projector PC:** `http://localhost:3000/projector`
- **Control PC (same LAN):** `https://<your-lan-ip>:3443/send`

## Keyboard Shortcuts
- **Projector PC:** `F` or double-click toggles fullscreen · `R` generates a new code (when idle)
- **Control PC:** `B` blanks/resumes the projector screen privately
