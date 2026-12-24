# StageBeam — Cloud Hybrid Projector Screen Casting

StageBeam connects a distant **Control PC** to a **Projector PC** using a **6-digit code** (or QR code). **Only screen video is shared** (no camera, no microphone, no audio) and displayed in **full screen** on the projector.

- **Live App:** https://stagebeam-mu.vercel.app
- **Projector Screen:** https://stagebeam-mu.vercel.app/projector
- **Control PC:** https://stagebeam-mu.vercel.app/send
- **Repository:** https://github.com/omspradippatil/stagebeam

## Cloud Hybrid Architecture
- **Frontend & API:** Deployed on **Vercel** (`public/` static + serverless `/api/info` & `/api/health`) with automatic deploys from `main`.
- **Signaling & Relay:** **Cloudflare Workers + SQLite Durable Objects** (`worker/`, WSS port 443) — pairs any two PCs across any Wi-Fi, hotspot, VPN, or firewall.
- **Auto (Hybrid) Video Delivery:**
  - **Direct P2P WebRTC** (fast path, hardware H.264/VP9/AV1, full native resolution, encrypted DTLS-SRTP)
  - **Fast WSS Cloud Relay** (automatic fallback when P2P is blocked — pipelined `OffscreenCanvas` JPEG/WebP frames over port 443 with backpressure acks)

## Keyboard Shortcuts
- **Projector PC:** `F` or double-click toggles fullscreen · `R` generates a new code (when idle)
- **Control PC:** `B` blanks/resumes the projector screen privately
