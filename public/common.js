(() => {
  'use strict';

  const PEER_PREFIX = 'stagebeam-v1-';
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  async function fetchServerInfo() {
    try {
      const res = await fetch('/api/info', { cache: 'no-store' });
      if (!res.ok) throw new Error('info status ' + res.status);
      return await res.json();
    } catch {
      // Fallback safely to cloud PeerJS on static hosting
      return {
        mode: 'cloud-peerjs',
        httpsEnabled: location.protocol === 'https:',
        signalingHost: '0.peerjs.com',
        lanIps: [],
      };
    }
  }

  function generateSixDigitCode() {
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const arr = new Uint32Array(1);
      window.crypto.getRandomValues(arr);
      return String(100000 + (arr[0] % 900000));
    }
    return String(100000 + Math.floor(Math.random() * 900000));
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
    ICE_SERVERS,
    fetchServerInfo,
    generateSixDigitCode,
  };
})();
