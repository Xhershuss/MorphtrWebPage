(() => {
  'use strict';

  const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api@1.7.14/model';
  const STORAGE_KEY = 'morphtr_yilbasi_state_v1';
  const GROUP_INDEX_KEY = 'morphtr_yilbasi_groups_v2';
  const SHARED_SYNC_URL_KEY = 'morphtr_yilbasi_sync_url_v2';
  const ADMIN_SESSION_KEY = 'morphtr_yilbasi_admin_unlocked';
  const GOD_SESSION_KEY = 'morphtr_yilbasi_god_unlocked';
  const ADMIN_VERIFIED_MAP_KEY = 'morphtr_yilbasi_verified_admins_v1';
  const ADMIN_SETUP_MAP_KEY = 'morphtr_yilbasi_setup_groups_v1';
  const FIREBASE_AUTH_CACHE_KEY = 'morphtr_yilbasi_fb_auth_v1';
  const GROUP_KEYS_STORAGE_KEY = 'morphtr_yilbasi_group_keys_v1';
  const DEFAULT_FIREBASE_API_KEY = 'AIzaSyAiWpIS_qUGq7TX-YMWPFkSdZT7Aw4e2Ns';
  const DEFAULT_GROUP_ID = 'varsayilan';
  const KONAMI_SEQ = [
    'ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown',
    'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight',
    'b', 'a'
  ];
  const RING_CIRCUMFERENCE = 640.88;
  const MAX_DESCRIPTORS_PER_PERSON = 10;

  const DEFAULT_STATE = {
    version: 1,
    event: {
      title: 'Yılbaşı Çekilişi',
      year: '2027',
      budget: '',
      date: '',
      subtitle: 'Yüzünü kameraya göster, hediye alacağın kişiyi gizlice öğren.'
    },
    settings: {
      threshold: 0.52,
      theme: 'orman',
      mode: 'pool',
      syncUrl: '',
      firebaseApiKey: DEFAULT_FIREBASE_API_KEY
    },
    participants: [],
    exclusions: [],
    draw: null
  };

  const THEMES = {
    gece: {
      themeColor: '#09090b',
      revealPrompt: 'Kartın üzerindeki pirinç folyoyu parmağınla veya fareyle kazı.',
      confetti: ['#f3ede2', '#c7a76c', '#8f2326', '#ffffff']
    },
    orman: {
      themeColor: '#071310',
      revealPrompt: 'Altın piyango folyosunu parmağınla veya fareyle kazı.',
      confetti: ['#cbb078', '#f5efe2', '#174736', '#ffffff']
    }
  };

  let state = cloneState(DEFAULT_STATE);
  let activeGroupId = DEFAULT_GROUP_ID;
  let groupRegistry = { activeGroupId: DEFAULT_GROUP_ID, groups: {} };
  let sharedSyncUrl = '';
  let isLocalDraft = false;
  let modelsLoaded = false;
  let modelsLoadingPromise = null;
  let debugHudEnabled = false;
  let showAdminPairings = false;
  let konamiIndex = 0;

  let activeStream = null;
  let scanTimer = null;
  let scannerActive = false;
  let scanPurpose = 'normal';
  let consecutiveMatches = { id: null, count: 0 };
  let livenessState = { participant: null, baselineEar: 0, minEar: 1, closedSeen: false, verifyAttempts: 0, startedAt: 0, lastSeenAt: 0 };
  let lastCloudPullAt = 0;
  let pendingSyncGroupId = null;
  let configSyncTimer = null;
  let activeConfigPushPromise = null;
  let revealTimeline = null;
  let envelopeTimeline = null;
  let activeParticipantId = null;
  let drawIsLocalPreview = false;
  let isIdeaSubmitting = false;
  let islandResetTimer = null;
  let scrambleTimer = null;

  let enrollStream = null;
  let enrollTargetId = null;

  const $ = (id) => document.getElementById(id);

  function cloneState(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function makeId() {
    return 'p_' + Math.random().toString(36).slice(2, 9);
  }

  function sanitizeGroupId(raw) {
    let val = String(raw || '').trim();
    if (!val) return '';
    try {
      if (/^https?:\/\//i.test(val) || val.includes('?g=') || val.includes('#g=')) {
        const fakeUrl = val.startsWith('http') ? new URL(val) : new URL(val, window.location.origin);
        const q = fakeUrl.searchParams.get('g');
        const h = fakeUrl.hash.match(/g=([a-zA-Z0-9_-]+)/)?.[1];
        if (q || h) val = q || h;
      }
    } catch {
      // ignore URL parse error
    }
    const trMap = { ğ: 'g', ü: 'u', ş: 's', ı: 'i', İ: 'i', ö: 'o', ç: 'c', Ğ: 'g', Ü: 'u', Ş: 's', Ö: 'o', Ç: 'c' };
    val = val.replace(/[ğüşiİöçĞÜŞÖÇ]/g, (ch) => trMap[ch] || ch).toLowerCase();
    val = val.replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
    return val.slice(0, 32);
  }

  const GroupCrypto = (() => {
    const subtle = () => window.crypto?.subtle || null;

    function toB64Url(bytes) {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function fromB64Url(str) {
      const padded = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(padded + '==='.slice((padded.length + 3) % 4));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function generateKeyString() {
      if (!window.crypto?.getRandomValues || !subtle()) return '';
      const raw = new Uint8Array(32);
      window.crypto.getRandomValues(raw);
      return toB64Url(raw);
    }

    async function importKey(keyStr) {
      const s = subtle();
      if (!s || !keyStr) return null;
      const raw = fromB64Url(keyStr);
      if (raw.length !== 32) return null;
      return s.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    }

    async function encryptJson(keyStr, obj) {
      const key = await importKey(keyStr);
      if (!key) return null;
      const iv = new Uint8Array(12);
      window.crypto.getRandomValues(iv);
      const data = new TextEncoder().encode(JSON.stringify(obj));
      const buf = await subtle().encrypt({ name: 'AES-GCM', iv }, key, data);
      return { v: 2, iv: toB64Url(iv), ct: toB64Url(new Uint8Array(buf)) };
    }

    async function decryptJson(keyStr, box) {
      if (!box || box.v !== 2 || !box.iv || !box.ct) return null;
      const key = await importKey(keyStr);
      if (!key) return null;
      const buf = await subtle().decrypt(
        { name: 'AES-GCM', iv: fromB64Url(box.iv) },
        key,
        fromB64Url(box.ct)
      );
      return JSON.parse(new TextDecoder().decode(new Uint8Array(buf)));
    }

    return { generateKeyString, encryptJson, decryptJson };
  })();

  function readGroupKeys() {
    try {
      const raw = localStorage.getItem(GROUP_KEYS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function getGroupKey(groupId = activeGroupId) {
    const map = readGroupKeys();
    return String(map[groupId] || '').trim();
  }

  function setGroupKey(groupId, keyStr) {
    if (!groupId || !keyStr) return;
    try {
      const map = readGroupKeys();
      map[groupId] = String(keyStr).trim();
      localStorage.setItem(GROUP_KEYS_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore
    }
  }

  function moveGroupKey(oldId, newId) {
    const k = getGroupKey(oldId);
    if (!k) return;
    try {
      const map = readGroupKeys();
      delete map[oldId];
      map[newId] = k;
      localStorage.setItem(GROUP_KEYS_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore
    }
  }

  function extractInviteParams(raw) {
    const txt = String(raw || '').trim();
    if (!txt) return { groupId: '', key: '' };
    let groupId = '';
    let key = '';
    try {
      if (/^https?:\/\//i.test(txt) || txt.includes('?g=') || txt.includes('#g=') || txt.includes('k=')) {
        const fakeUrl = txt.startsWith('http') ? new URL(txt) : new URL(txt, window.location.origin);
        groupId = fakeUrl.searchParams.get('g') || fakeUrl.hash.match(/g=([a-zA-Z0-9_-]+)/)?.[1] || '';
        key = fakeUrl.hash.match(/k=([A-Za-z0-9_-]+)/)?.[1] || fakeUrl.searchParams.get('k') || '';
      } else {
        groupId = txt;
      }
    } catch {
      groupId = txt;
    }
    return { groupId: sanitizeGroupId(groupId), key };
  }

  function makeGroupId(name) {
    const slug = sanitizeGroupId(name).slice(0, 12) || 'grup';
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    let suffix = '';
    if (window.crypto?.getRandomValues) {
      const bytes = new Uint8Array(10);
      window.crypto.getRandomValues(bytes);
      for (let i = 0; i < bytes.length; i++) {
        suffix += alphabet[bytes[i] % alphabet.length];
      }
    } else {
      suffix = Math.random().toString(36).slice(2, 12);
    }
    return `${slug}-${suffix}`;
  }

  function getGroupInviteUrl(groupId = activeGroupId) {
    const url = new URL(window.location.href);
    url.pathname = '/yilbasi/';
    url.search = '';
    url.searchParams.set('g', groupId);
    const k = getGroupKey(groupId);
    url.hash = k ? `k=${k}` : '';
    return url.toString();
  }

  function setBrowserGroupParam(groupId) {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('g', groupId);
      const k = getGroupKey(groupId);
      url.hash = k ? `k=${k}` : '';
      window.history.replaceState(null, '', url.toString());
    } catch {
      // ignore history errors
    }
  }

  function getGroupIdFromUrl() {
    try {
      const parsed = extractInviteParams(window.location.href);
      if (parsed.groupId && parsed.key) {
        setGroupKey(parsed.groupId, parsed.key);
      }
      return parsed.groupId;
    } catch {
      return '';
    }
  }

  function readSessionMap(key) {
    try {
      const raw = sessionStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSessionMap(key, map) {
    try {
      sessionStorage.setItem(key, JSON.stringify(map));
    } catch {
      // ignore storage errors
    }
  }

  function getGroupAdmins(targetParticipants = state.participants) {
    return (Array.isArray(targetParticipants) ? targetParticipants : []).filter((p) => Boolean(p && p.isAdmin));
  }

  function getEnrolledAdmins(targetParticipants = state.participants) {
    return getGroupAdmins(targetParticipants).filter((p) => Array.isArray(p.descriptors) && p.descriptors.length > 0);
  }

  function getVerifiedAdminParticipant(groupId = activeGroupId) {
    const map = readSessionMap(ADMIN_VERIFIED_MAP_KEY);
    const id = map[groupId];
    if (!id) return null;
    return state.participants.find((p) => p.id === id && p.isAdmin) || null;
  }

  function setVerifiedAdminForGroup(groupId, participantId) {
    const map = readSessionMap(ADMIN_VERIFIED_MAP_KEY);
    map[groupId] = participantId;
    writeSessionMap(ADMIN_VERIFIED_MAP_KEY, map);
    try {
      sessionStorage.setItem(ADMIN_SESSION_KEY, '1');
    } catch {
      // ignore
    }
  }

  function markGroupInSetupSession(groupId = activeGroupId) {
    const map = readSessionMap(ADMIN_SETUP_MAP_KEY);
    map[groupId] = true;
    writeSessionMap(ADMIN_SETUP_MAP_KEY, map);
    try {
      sessionStorage.setItem(ADMIN_SESSION_KEY, '1');
    } catch {
      // ignore
    }
  }

  function isGroupInSetupSession(groupId = activeGroupId) {
    const map = readSessionMap(ADMIN_SETUP_MAP_KEY);
    return Boolean(map[groupId]);
  }

  function isAdminUnlocked() {
    try {
      if (sessionStorage.getItem(ADMIN_SESSION_KEY) !== '1') return false;
    } catch {
      return false;
    }
    const enrolledAdmins = getEnrolledAdmins();
    if (enrolledAdmins.length === 0) return true;
    if (getVerifiedAdminParticipant(activeGroupId)) return true;
    return isGroupInSetupSession(activeGroupId);
  }

  function isGodUnlocked() {
    try {
      return sessionStorage.getItem(GOD_SESSION_KEY) === '1';
    } catch {
      return false;
    }
  }

  // ==================== DYNAMIC ISLAND NOTIFICATIONS ====================
  function setIslandStatus(message, type = 'idle', persist = false) {
    const island = $('dynamicIsland');
    const label = $('islandLabel');
    if (!island || !label) return;

    clearTimeout(islandResetTimer);
    island.classList.remove('is-alert', 'is-error', 'is-success');

    if (type !== 'idle') {
      island.classList.add('is-alert');
      if (type === 'error') island.classList.add('is-error');
      if (type === 'success') island.classList.add('is-success');
    }

    label.textContent = message;

    if (window.gsap) {
      gsap.fromTo(island, { scale: 0.96 }, { scale: 1, duration: 0.32, ease: 'back.out(1.6)', overwrite: true });
    }

    if (!persist && type !== 'idle') {
      islandResetTimer = setTimeout(() => {
        resetIslandToResting();
      }, 3400);
    }
  }

  function resetIslandToResting() {
    const phase = getAppPhase();
    let label = 'Hazırlık';
    if (phase === 'draw-ready') {
      label = 'Kura hazır';
    } else if (phase === 'collect-ideas') {
      const submittedCount = state.participants.filter((p) => hasSubmittedIdeas(p)).length;
      label = `Fikir havuzu (${submittedCount}/${state.participants.length})`;
    }
    setIslandStatus(label, 'idle', true);
  }

  function showToast(message, type = 'info') {
    setIslandStatus(message, type, false);
  }

  // ==================== TEXT SCRAMBLE & MAGNETIC MICRO-PHYSICS ====================
  function scrambleText(el, finalText) {
    if (!el) return;
    if (scrambleTimer) clearInterval(scrambleTimer);
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    const len = finalText.length;
    let frame = 0;
    const totalFrames = 14;

    scrambleTimer = setInterval(() => {
      frame += 1;
      const progress = frame / totalFrames;
      const revealCount = Math.floor(progress * len);
      let out = '';
      for (let i = 0; i < len; i++) {
        if (i < revealCount || finalText[i] === ' ') {
          out += finalText[i];
        } else {
          out += chars[Math.floor(Math.random() * chars.length)];
        }
      }
      el.textContent = out;
      if (frame >= totalFrames) {
        clearInterval(scrambleTimer);
        scrambleTimer = null;
        el.textContent = finalText;
      }
    }, 32);
  }

  function bindMagneticButtons() {
    if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return;
    document.querySelectorAll('.magnetic').forEach((el) => {
      el.addEventListener('pointermove', (e) => {
        const r = el.getBoundingClientRect();
        const dx = ((e.clientX - r.left) / r.width - 0.5) * 14;
        const dy = ((e.clientY - r.top) / r.height - 0.5) * 10;
        if (window.gsap) {
          gsap.to(el, { x: dx, y: dy, duration: 0.25, ease: 'power2.out', overwrite: 'auto' });
        } else {
          el.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
        }
      });
      el.addEventListener('pointerleave', () => {
        if (window.gsap) {
          gsap.to(el, { x: 0, y: 0, duration: 0.45, ease: 'elastic.out(1, 0.45)', overwrite: 'auto' });
        } else {
          el.style.transform = '';
        }
      });
    });
  }

  // ==================== SOUND ENGINE ====================
  const SoundEngine = (() => {
    let ctx = null;
    let muted = false;
    let noiseNode = null;
    let scratchBand = null;
    let scratchHigh = null;
    let scratchGain = null;
    let scratchActive = false;
    let scratchIdleTimer = null;

    function ensureCtx() {
      if (muted) return null;
      if (!ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        ctx = new AudioCtx();
      }
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      return ctx;
    }

    function ensureScratchGraph(c) {
      if (noiseNode || !c) return;
      const bufSize = c.sampleRate * 2;
      const buf = c.createBuffer(1, bufSize, c.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < bufSize; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      noiseNode = c.createBufferSource();
      noiseNode.buffer = buf;
      noiseNode.loop = true;

      scratchHigh = c.createBiquadFilter();
      scratchHigh.type = 'highpass';
      scratchHigh.frequency.value = 650;

      scratchBand = c.createBiquadFilter();
      scratchBand.type = 'bandpass';
      scratchBand.frequency.value = 1400;
      scratchBand.Q.value = 2.8;

      scratchGain = c.createGain();
      scratchGain.gain.value = 0;

      noiseNode.connect(scratchHigh);
      scratchHigh.connect(scratchBand);
      scratchBand.connect(scratchGain);
      scratchGain.connect(c.destination);
      noiseNode.start();
    }

    function playTone(freq, duration = 0.18, type = 'sine', gainVal = 0.07, delay = 0) {
      const c = ensureCtx();
      if (!c) return;
      const now = c.currentTime + delay;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    function stopScratchSound() {
      scratchActive = false;
      clearTimeout(scratchIdleTimer);
      if (ctx && scratchGain) {
        scratchGain.gain.setTargetAtTime(0, ctx.currentTime, 0.035);
      }
    }

    return {
      toggleMute() {
        muted = !muted;
        $('soundOnIcon').classList.toggle('hidden', muted);
        $('soundOffIcon').classList.toggle('hidden', !muted);
        if (muted) {
          stopScratchSound();
        } else {
          playTone(784, 0.14, 'triangle', 0.06);
        }
      },
      tick() {
        playTone(880, 0.06, 'sine', 0.035);
      },
      startScratchSound() {
        const c = ensureCtx();
        if (!c) return;
        ensureScratchGraph(c);
        scratchActive = true;
        scratchGain.gain.setTargetAtTime(0.08, c.currentTime, 0.015);
      },
      updateScratchSound(speed) {
        if (muted || !scratchActive || !ctx || !scratchBand || !scratchGain) return;
        const now = ctx.currentTime;
        const freq = Math.min(3400, Math.max(900, 950 + speed * 75));
        const gain = Math.min(0.24, Math.max(0.05, speed * 0.009));
        scratchBand.frequency.setTargetAtTime(freq, now, 0.015);
        scratchGain.gain.setTargetAtTime(gain, now, 0.015);

        clearTimeout(scratchIdleTimer);
        scratchIdleTimer = setTimeout(() => {
          if (ctx && scratchGain) {
            scratchGain.gain.setTargetAtTime(0, ctx.currentTime, 0.03);
          }
        }, 70);
      },
      stopScratchSound,
      cardCharge() {
        [392, 493.88, 587.33, 783.99].forEach((f, i) => {
          playTone(f, 0.18, 'triangle', 0.045, i * 0.09);
        });
      },
      lockSuccess() {
        playTone(587.33, 0.18, 'triangle', 0.07, 0);
        playTone(783.99, 0.2, 'triangle', 0.07, 0.09);
        playTone(1046.5, 0.36, 'sine', 0.08, 0.18);
      },
      envelopeOpen() {
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
          playTone(f, 0.42, 'triangle', 0.065, i * 0.08);
        });
      },
      paperFold() {
        playTone(440, 0.14, 'triangle', 0.04, 0);
        playTone(349.23, 0.18, 'sine', 0.04, 0.08);
      },
      waxStamp() {
        playTone(145, 0.22, 'sine', 0.12, 0);
        playTone(880, 0.24, 'triangle', 0.045, 0.04);
      },
      envelopeFly() {
        [523.25, 659.25, 783.99, 1174.66].forEach((f, i) => {
          playTone(f, 0.28, 'sine', 0.055, i * 0.065);
        });
      },
      konamiUnlock() {
        [659.25, 783.99, 1318.5, 1046.5, 1174.66, 1567.98].forEach((f, i) => {
          playTone(f, 0.15, 'square', 0.03, i * 0.06);
        });
      }
    };
  })();

  // ==================== THEME ENGINE ====================
  function getActiveThemeId() {
    const id = state.settings?.theme || 'orman';
    return THEMES[id] ? id : 'orman';
  }

  function playEntranceChoreography() {
    if (!window.gsap) return;
    gsap.fromTo(
      ['.hero-block', '#artDecoSunburst', '#portraitFrame', '.action-area'],
      { opacity: 0, y: 18, scale: 0.98 },
      { opacity: 1, y: 0, scale: 1, duration: 0.52, stagger: 0.07, ease: 'power3.out', clearProps: 'transform,opacity', overwrite: 'auto' }
    );
  }

  function applyTheme(themeId) {
    const safeId = THEMES[themeId] ? themeId : 'orman';
    if (safeId === 'gece') {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = safeId;
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEMES[safeId].themeColor);

    document.querySelectorAll('.theme-option[data-theme-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeChoice === safeId);
    });

    if (!$('stageReveal').classList.contains('hidden') && !$('scratchOverlay').classList.contains('hidden')) {
      requestAnimationFrame(() => ScratchCard.initCanvas());
    }
  }

  function fireCelebrationConfetti() {
    if (typeof confetti !== 'function') return;
    const colors = THEMES[getActiveThemeId()].confetti;
    // Wave 1: Center starburst
    confetti({ particleCount: 48, spread: 80, origin: { x: 0.5, y: 0.55 }, colors });
    // Wave 2: Twin side cannons
    setTimeout(() => {
      confetti({ particleCount: 42, angle: 60, spread: 54, origin: { x: 0.12, y: 0.66 }, colors });
      confetti({ particleCount: 42, angle: 120, spread: 54, origin: { x: 0.88, y: 0.66 }, colors });
    }, 220);
    // Wave 3: Top golden rain shower
    setTimeout(() => {
      confetti({ particleCount: 36, angle: 90, spread: 130, startVelocity: 24, gravity: 0.75, origin: { x: 0.5, y: 0.08 }, colors });
    }, 550);
  }

  // ==================== INTERACTIVE LOTTERY SCRATCH-OFF (ALL THEMES) ====================
  const ScratchCard = (() => {
    let drawing = false;
    let completed = false;
    let lastPos = null;
    let lastTime = 0;
    let strokeCounter = 0;
    let flakes = [];
    let debrisRaf = null;
    let currentFoilColor = '#e5cfa0';
    let logicalW = 380;
    let logicalH = 380;

    function getFoilPalette(themeId) {
      if (themeId === 'buzul') {
        return {
          stops: ['#dce5f0', '#9fb1c7', '#eef4fa', '#7f93ab'],
          flake: '#dce5f0',
          ink: 'rgba(12, 22, 36, 0.8)',
          subInk: 'rgba(12, 22, 36, 0.58)',
          lattice: 'rgba(255, 255, 255, 0.15)'
        };
      }
      if (themeId === 'orman') {
        return {
          stops: ['#e5cfa0', '#b8944a', '#f2e0b6', '#9b7733'],
          flake: '#e5cfa0',
          ink: 'rgba(7, 19, 16, 0.82)',
          subInk: 'rgba(7, 19, 16, 0.6)',
          lattice: 'rgba(255, 255, 255, 0.15)'
        };
      }
      return {
        stops: ['#e8cf8e', '#c79f4e', '#f0daa0', '#b58b3a'],
        flake: '#e8cf8e',
        ink: 'rgba(22, 20, 18, 0.8)',
        subInk: 'rgba(22, 20, 18, 0.58)',
        lattice: 'rgba(255, 255, 255, 0.13)'
      };
    }

    function spawnDebris(x, y) {
      for (let i = 0; i < 3; i++) {
        flakes.push({
          x: x + (Math.random() - 0.5) * 14,
          y: y + (Math.random() - 0.5) * 14,
          vx: (Math.random() - 0.5) * 3.8,
          vy: -1.4 - Math.random() * 2.2,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.28,
          size: 2.2 + Math.random() * 3.2,
          life: 1
        });
      }
      if (!debrisRaf) {
        debrisRaf = requestAnimationFrame(tickDebris);
      }
    }

    function tickDebris() {
      const dCanvas = $('scratchDebrisCanvas');
      if (!dCanvas) {
        debrisRaf = null;
        return;
      }
      const dCtx = dCanvas.getContext('2d');
      dCtx.clearRect(0, 0, logicalW, logicalH);

      for (let i = flakes.length - 1; i >= 0; i--) {
        const f = flakes[i];
        f.x += f.vx;
        f.y += f.vy;
        f.vy += 0.18;
        f.rot += f.vrot;
        f.life -= 0.028;
        if (f.life <= 0 || f.y > logicalH + 12) {
          flakes.splice(i, 1);
          continue;
        }
        dCtx.save();
        dCtx.globalAlpha = Math.max(0, f.life);
        dCtx.translate(f.x, f.y);
        dCtx.rotate(f.rot);
        dCtx.fillStyle = currentFoilColor;
        dCtx.fillRect(-f.size / 2, -f.size / 2, f.size, f.size * 0.65);
        dCtx.restore();
      }

      if (flakes.length > 0) {
        debrisRaf = requestAnimationFrame(tickDebris);
      } else {
        debrisRaf = null;
      }
    }

    function initCanvas() {
      const canvas = $('scratchCanvas');
      const dCanvas = $('scratchDebrisCanvas');
      if (!canvas) return;
      const rect = canvas.parentElement.getBoundingClientRect();
      const dpr = Math.max(2, Math.min(window.devicePixelRatio || 1, 3));
      const w = Math.max(260, Math.round(rect.width || 380));
      const h = Math.max(260, Math.round(rect.height || 380));
      logicalW = w;
      logicalH = h;

      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      if (dCanvas) {
        dCanvas.width = Math.round(w * dpr);
        dCanvas.height = Math.round(h * dpr);
        dCanvas.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
      }
      completed = false;
      drawing = false;
      lastPos = null;
      strokeCounter = 0;
      flakes = [];

      const themeId = getActiveThemeId();
      const pal = getFoilPalette(themeId);
      currentFoilColor = pal.flake;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = 'source-over';

      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, pal.stops[0]);
      grad.addColorStop(0.35, pal.stops[1]);
      grad.addColorStop(0.65, pal.stops[2]);
      grad.addColorStop(1, pal.stops[3]);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Brushed horizontal metallic lines
      ctx.strokeStyle = pal.lattice;
      ctx.lineWidth = 1;
      for (let y = 4; y < h; y += 6) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      // Subtle lottery diagonal diamond lattice
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.045)';
      for (let d = -h; d < w + h; d += 26) {
        ctx.beginPath();
        ctx.moveTo(d, 0);
        ctx.lineTo(d + h, h);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(d, h);
        ctx.lineTo(d + h, 0);
        ctx.stroke();
      }

      // Micro metallic glitter specks
      for (let i = 0; i < 160; i++) {
        const gx = Math.random() * w;
        const gy = Math.random() * h;
        ctx.fillStyle = Math.random() < 0.5 ? 'rgba(255,255,255,0.22)' : 'rgba(0,0,0,0.08)';
        ctx.fillRect(gx, gy, 1.5, 1.5);
      }

      ctx.fillStyle = pal.ink;
      ctx.font = '600 22px Outfit, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Kazı ve Gör', w / 2, h / 2 - 6);
      ctx.font = '500 13px Outfit, sans-serif';
      ctx.fillStyle = pal.subInk;
      ctx.fillText('Hediye alacağın kişi altında gizli', w / 2, h / 2 + 20);
    }

    function getPos(e, canvas) {
      const r = canvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return {
        x: clientX - r.left,
        y: clientY - r.top
      };
    }

    function scratchAt(e) {
      if (!drawing || completed) return;
      const canvas = $('scratchCanvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const pos = getPos(e, canvas);
      const now = performance.now();

      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0, 0, 0, 1)';
      ctx.fillStyle = 'rgba(0, 0, 0, 1)';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 52;

      ctx.beginPath();
      if (lastPos) {
        ctx.moveTo(lastPos.x, lastPos.y);
        ctx.lineTo(pos.x, pos.y);
        const dist = Math.hypot(pos.x - lastPos.x, pos.y - lastPos.y);
        const dt = Math.max(8, now - lastTime);
        const speed = (dist / dt) * 16;
        SoundEngine.updateScratchSound(speed);
      } else {
        ctx.moveTo(pos.x - 0.1, pos.y);
        ctx.lineTo(pos.x, pos.y);
      }
      ctx.stroke();

      spawnDebris(pos.x, pos.y);
      lastPos = pos;
      lastTime = now;

      strokeCounter += 1;
      if (strokeCounter % 10 === 0) checkProgress(canvas, ctx);
    }

    function checkProgress(canvas, ctx) {
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let clearPixels = 0;
      const step = 64;
      const total = Math.floor(data.length / (4 * step));
      for (let i = 3; i < data.length; i += 4 * step) {
        if (data[i] < 128) clearPixels += 1;
      }
      const ratio = clearPixels / Math.max(1, total);
      if (ratio >= 0.48) {
        finishScratch();
      }
    }

    function finishScratch() {
      if (completed) return;
      completed = true;
      drawing = false;
      lastPos = null;
      SoundEngine.stopScratchSound();
      if (navigator.vibrate) navigator.vibrate([15, 25, 40]);
      SoundEngine.envelopeOpen();
      fireCelebrationConfetti();
      if (window.gsap) {
        gsap.to('#scratchOverlay', {
          opacity: 0,
          duration: 0.45,
          ease: 'power2.out',
          onComplete: () => {
            $('scratchOverlay').classList.add('hidden');
            showRevealCompleteUI();
          }
        });
      } else {
        $('scratchOverlay').classList.add('hidden');
        showRevealCompleteUI();
      }
    }

    function bind() {
      const canvas = $('scratchCanvas');
      if (!canvas) return;
      canvas.addEventListener('pointerdown', (e) => {
        if (completed) return;
        drawing = true;
        lastPos = null;
        lastTime = performance.now();
        canvas.setPointerCapture?.(e.pointerId);
        SoundEngine.startScratchSound();
        scratchAt(e);
      });
      canvas.addEventListener('pointermove', scratchAt);
      window.addEventListener('pointerup', () => {
        if (drawing) {
          drawing = false;
          lastPos = null;
          SoundEngine.stopScratchSound();
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!completed) checkProgress(canvas, ctx);
        }
      });
      window.addEventListener('pointercancel', () => {
        if (drawing) {
          drawing = false;
          lastPos = null;
          SoundEngine.stopScratchSound();
        }
      });
    }

    return { initCanvas, finishScratch, bind };
  })();

  // ==================== CLOUD SYNC (FIREBASE REALTIME DB REST) ====================
  function sanitizeSyncUrl(rawUrl) {
    let url = String(rawUrl || '').trim();
    if (!url) return '';
    url = url.replace(/\/yilbasi\.json.*$/i, '').replace(/\/+$/, '');
    if (!/^https:\/\/.+/i.test(url)) return '';
    return url;
  }

  function hasSubmittedIdeas(p) {
    if (!p) return false;
    const filled = (Array.isArray(p.ideas) ? p.ideas : []).filter((item) => String(item || '').trim().length > 0);
    return Boolean(p.ideasSubmitted) || filled.length >= 3;
  }

  function persistLocalSnapshot() {
    const sync = sanitizeSyncUrl(state.settings?.syncUrl || sharedSyncUrl);
    if (sync) {
      sharedSyncUrl = sync;
      state.settings.syncUrl = sync;
      try {
        localStorage.setItem(SHARED_SYNC_URL_KEY, sync);
      } catch {
        // ignore
      }
    }

    const existing = groupRegistry.groups[activeGroupId];
    groupRegistry.activeGroupId = activeGroupId;
    groupRegistry.groups[activeGroupId] = {
      id: activeGroupId,
      name: String(state.event?.title || existing?.name || activeGroupId),
      role: existing?.role || (isAdminUnlocked() ? 'admin' : 'member'),
      state: cloneState(state),
      updatedAt: new Date().toISOString()
    };

    try {
      localStorage.setItem(GROUP_INDEX_KEY, JSON.stringify(groupRegistry));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn('LocalStorage write failed:', e);
    }
  }

  const CloudSync = (() => {
    let authSession = null;
    let inflightAuth = null;

    function getBaseUrl() {
      return sanitizeSyncUrl(state.settings?.syncUrl || sharedSyncUrl || '');
    }

    function getApiKey() {
      return String(state.settings?.firebaseApiKey || DEFAULT_FIREBASE_API_KEY || '').trim();
    }

    function isEnabled() {
      return Boolean(getBaseUrl());
    }

    function groupPath(groupId = activeGroupId) {
      return `yilbasi/groups/${encodeURIComponent(groupId || DEFAULT_GROUP_ID)}`;
    }

    async function fetchWithTimeout(url, options = {}, timeoutMs = 5500) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        return await fetch(url, { ...options, signal: ctrl.signal, cache: 'no-store' });
      } finally {
        clearTimeout(timer);
      }
    }

    function loadCachedAuth() {
      if (authSession) return authSession;
      try {
        const raw = localStorage.getItem(FIREBASE_AUTH_CACHE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && parsed.idToken && parsed.expiresAt) {
          authSession = parsed;
        }
      } catch {
        // ignore storage errors
      }
      return authSession;
    }

    function saveCachedAuth(next) {
      authSession = next;
      try {
        if (next) {
          localStorage.setItem(FIREBASE_AUTH_CACHE_KEY, JSON.stringify(next));
        } else {
          localStorage.removeItem(FIREBASE_AUTH_CACHE_KEY);
        }
      } catch {
        // ignore
      }
    }

    async function ensureAuthToken(forceRefresh = false) {
      const apiKey = getApiKey();
      if (!apiKey) return '';
      const cached = loadCachedAuth();
      if (!forceRefresh && cached?.idToken && Number(cached.expiresAt || 0) > Date.now() + 60000) {
        return cached.idToken;
      }
      if (inflightAuth) return inflightAuth;

      inflightAuth = (async () => {
        try {
          if (!forceRefresh && cached?.refreshToken) {
            const refRes = await fetchWithTimeout(
              `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(cached.refreshToken)}`
              },
              6000
            );
            if (refRes.ok) {
              const refData = await refRes.json();
              if (refData?.id_token) {
                const next = {
                  idToken: refData.id_token,
                  refreshToken: refData.refresh_token || cached.refreshToken,
                  expiresAt: Date.now() + Number(refData.expires_in || 3600) * 1000
                };
                saveCachedAuth(next);
                return next.idToken;
              }
            }
          }

          const signRes = await fetchWithTimeout(
            `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(apiKey)}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ returnSecureToken: true })
            },
            6000
          );
          if (!signRes.ok) return '';
          const signData = await signRes.json();
          if (!signData?.idToken) return '';
          const next = {
            idToken: signData.idToken,
            refreshToken: signData.refreshToken || '',
            expiresAt: Date.now() + Number(signData.expiresIn || 3600) * 1000
          };
          saveCachedAuth(next);
          return next.idToken;
        } catch (err) {
          console.warn('Firebase anonymous auth failed:', err);
          return '';
        } finally {
          inflightAuth = null;
        }
      })();

      return inflightAuth;
    }

    async function authedFetch(rawUrl, options = {}, timeoutMs = 5500) {
      let token = await ensureAuthToken(false);
      const buildUrl = (tok) => (tok ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}auth=${encodeURIComponent(tok)}` : rawUrl);
      let res = await fetchWithTimeout(buildUrl(token), options, timeoutMs);
      if (res.status === 401 && getApiKey()) {
        saveCachedAuth(null);
        token = await ensureAuthToken(true);
        if (token) {
          res = await fetchWithTimeout(buildUrl(token), options, timeoutMs);
        }
      }
      return res;
    }

    async function pull(targetGroupId = activeGroupId) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        if (pendingSyncGroupId === targetGroupId) {
          await flushConfigSync(targetGroupId);
        } else if (activeConfigPushPromise) {
          await activeConfigPushPromise.catch(() => {});
        }
        const res = await authedFetch(`${base}/${groupPath(targetGroupId)}.json`);
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        const remote = await res.json();
        if (!remote || typeof remote !== 'object') return { ok: true, empty: true };

        const groupKey = getGroupKey(targetGroupId);
        let changed = false;

        const rawSubs = remote.submissions && typeof remote.submissions === 'object' ? remote.submissions : {};
        const subs = {};
        for (const [pid, rawSub] of Object.entries(rawSubs)) {
          if (rawSub && typeof rawSub === 'object' && rawSub.encrypted) {
            if (!groupKey) continue;
            try {
              subs[pid] = await GroupCrypto.decryptJson(groupKey, rawSub.encrypted);
            } catch {
              subs[pid] = null;
            }
          } else {
            subs[pid] = rawSub;
          }
        }

        if (remote.config && typeof remote.config === 'object') {
          let cfg = remote.config;
          if (cfg.encrypted) {
            if (!groupKey) {
              return { ok: false, reason: 'Bu grup şifreli — tam davet linkiyle (#k=...) açmalısın.' };
            }
            try {
              cfg = await GroupCrypto.decryptJson(groupKey, cfg.encrypted);
            } catch {
              cfg = null;
            }
            if (!cfg || typeof cfg !== 'object') {
              return { ok: false, reason: 'Grup verisi çözülemedi — linkteki anahtar geçersiz.' };
            }
          }

          if (cfg.event && typeof cfg.event === 'object') {
            state.event = { ...state.event, ...cfg.event };
            changed = true;
          }
          if (cfg.settings && typeof cfg.settings === 'object') {
            if (cfg.settings.threshold !== undefined) state.settings.threshold = Number(cfg.settings.threshold) || 0.52;
            if (cfg.settings.theme) state.settings.theme = cfg.settings.theme === 'gece' ? 'gece' : 'orman';
            if (cfg.settings.mode === 'classic' || cfg.settings.mode === 'pool') state.settings.mode = cfg.settings.mode;
            changed = true;
          }
          if (Array.isArray(cfg.exclusions)) {
            state.exclusions = cfg.exclusions;
            changed = true;
          }
          if (Array.isArray(cfg.participants)) {
            state.participants = cfg.participants.map((cp) => {
              const sub = subs[cp.id];
              const ideas = sub && Array.isArray(sub.ideas)
                ? [0, 1, 2].map((i) => String(sub.ideas[i] || '').trim())
                : ['', '', ''];
              const hasRemoteSub = Boolean(sub) && ideas.some((x) => x.length > 0);
              return {
                id: cp.id || makeId(),
                name: String(cp.name || ''),
                hint: String(cp.hint || ''),
                ideas,
                ideasSubmitted: hasRemoteSub,
                ideasSubmittedAt: hasRemoteSub ? (sub?.submittedAt || null) : null,
                isAdmin: Boolean(cp.isAdmin),
                descriptors: Array.isArray(cp.descriptors) ? cp.descriptors : []
              };
            });
            changed = true;
          }
        }

        state.participants.forEach((p) => {
          const sub = subs[p.id];
          if (sub && Array.isArray(sub.ideas)) {
            const cleanIdeas = [0, 1, 2].map((i) => String(sub.ideas[i] || '').trim());
            if (cleanIdeas.some(Boolean)) {
              p.ideas = cleanIdeas;
              p.ideasSubmitted = true;
              p.ideasSubmittedAt = sub.submittedAt || p.ideasSubmittedAt || new Date().toISOString();
              changed = true;
            }
          } else if (sub === null && p.ideasSubmitted) {
            p.ideas = ['', '', ''];
            p.ideasSubmitted = false;
            p.ideasSubmittedAt = null;
            changed = true;
          }
        });

        if (!drawIsLocalPreview && (remote.draw !== undefined || (remote.config && typeof remote.config === 'object'))) {
          let resolvedDraw = remote.draw;
          if (resolvedDraw && resolvedDraw.encrypted) {
            if (groupKey) {
              try {
                resolvedDraw = await GroupCrypto.decryptJson(groupKey, resolvedDraw.encrypted);
              } catch {
                resolvedDraw = null;
              }
            } else {
              resolvedDraw = null;
            }
          }
          const nextDraw = resolvedDraw && resolvedDraw.payload ? resolvedDraw : null;
          if (JSON.stringify(state.draw) !== JSON.stringify(nextDraw)) {
            state.draw = nextDraw;
            changed = true;
          }
        }

        if (changed) {
          persistLocalSnapshot();
        }
        lastCloudPullAt = Date.now();
        return { ok: true, remote, changed };
      } catch (err) {
        console.warn('CloudSync pull failed:', err);
        return { ok: false, reason: err?.message || 'Bağlantı hatası' };
      }
    }

    async function pushConfig(targetGroupId = activeGroupId) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        const payload = {
          version: state.version || 1,
          groupId: targetGroupId,
          event: { ...state.event },
          settings: {
            threshold: Number(state.settings?.threshold || 0.52),
            theme: getActiveThemeId(),
            mode: getDrawMode()
          },
          exclusions: Array.isArray(state.exclusions) ? state.exclusions : [],
          participants: state.participants.map((p) => ({
            id: p.id,
            name: String(p.name || ''),
            hint: String(p.hint || ''),
            isAdmin: Boolean(p.isAdmin),
            descriptors: Array.isArray(p.descriptors) ? p.descriptors : []
          })),
          updatedAt: new Date().toISOString()
        };
        const groupKey = getGroupKey(targetGroupId);
        let bodyObj = payload;
        if (groupKey) {
          const enc = await GroupCrypto.encryptJson(groupKey, payload);
          if (enc) {
            bodyObj = { v: 2, encrypted: enc, updatedAt: payload.updatedAt };
          }
        }
        const res = await authedFetch(
          `${base}/${groupPath(targetGroupId)}/config.json`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
          },
          9000
        );
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        return { ok: true };
      } catch (err) {
        console.warn('CloudSync pushConfig failed:', err);
        return { ok: false, reason: err?.message || 'Bağlantı hatası' };
      }
    }

    async function resetAll(targetGroupId = activeGroupId) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        const res = await authedFetch(`${base}/${groupPath(targetGroupId)}.json`, { method: 'DELETE' }, 7000);
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: err?.message || 'Bağlantı hatası' };
      }
    }

    async function pushSubmission(participantId, ideas) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        const payload = {
          ideas: [0, 1, 2].map((i) => String(ideas[i] || '').trim()),
          submittedAt: new Date().toISOString()
        };
        const groupKey = getGroupKey(activeGroupId);
        let bodyObj = payload;
        if (groupKey) {
          const enc = await GroupCrypto.encryptJson(groupKey, payload);
          if (enc) {
            bodyObj = { v: 2, encrypted: enc, submittedAt: payload.submittedAt };
          }
        }
        const res = await authedFetch(
          `${base}/${groupPath()}/submissions/${encodeURIComponent(participantId)}.json`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
          }
        );
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        return { ok: true };
      } catch (err) {
        console.warn('CloudSync pushSubmission failed:', err);
        return { ok: false, reason: err?.message || 'Bağlantı hatası' };
      }
    }

    async function deleteSubmission(participantId) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        const res = await authedFetch(
          `${base}/${groupPath()}/submissions/${encodeURIComponent(participantId)}.json`,
          { method: 'DELETE' }
        );
        return { ok: res.ok };
      } catch {
        return { ok: false };
      }
    }

    async function pushDraw(drawObj) {
      const base = getBaseUrl();
      if (!base) return { ok: false, reason: 'disabled' };
      try {
        const groupKey = getGroupKey(activeGroupId);
        let bodyObj = drawObj || null;
        if (drawObj && groupKey) {
          const enc = await GroupCrypto.encryptJson(groupKey, drawObj);
          if (enc) {
            bodyObj = { v: 2, encrypted: enc, drawnAt: drawObj.drawnAt || new Date().toISOString() };
          }
        }
        const res = await authedFetch(
          `${base}/${groupPath()}/draw.json`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyObj)
          }
        );
        if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
        return { ok: true };
      } catch (err) {
        console.warn('CloudSync pushDraw failed:', err);
        return { ok: false, reason: err?.message || 'Bağlantı hatası' };
      }
    }

    return {
      isEnabled,
      getBaseUrl,
      pull,
      pushConfig,
      pushSubmission,
      deleteSubmission,
      pushDraw,
      resetAll
    };
  })();

  function getDrawMode() {
    return state.settings?.mode === 'classic' ? 'classic' : 'pool';
  }

  function getAppPhase() {
    const pairings = decodeDraw(state.draw);
    const enrolledCount = state.participants.filter((p) => p.descriptors?.length > 0).length;
    const isDrawValid =
      Boolean(pairings) &&
      state.participants.length >= 2 &&
      state.participants.every((p) => Boolean(getPairingEntry(pairings, p.id))) &&
      enrolledCount >= 2;
    if (isDrawValid && !drawIsLocalPreview) return 'draw-ready';
    if (getDrawMode() === 'pool' && state.participants.length >= 2 && enrolledCount >= 2) return 'collect-ideas';
    return 'setup';
  }

  // ==================== OBFUSCATION & DERANGEMENT ====================
  function saltStream(salt, len) {
    const out = new Uint8Array(len);
    let h = 2166136261;
    for (let i = 0; i < salt.length; i++) {
      h ^= salt.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let i = 0; i < len; i++) {
      h ^= (i + 1) * 374761393;
      h = Math.imul(h, 668265263);
      out[i] = (h >>> 16) & 0xff;
    }
    return out;
  }

  function encodeDraw(pairingsMap) {
    const salt = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const json = JSON.stringify(pairingsMap);
    const bytes = new TextEncoder().encode(json);
    const mask = saltStream(salt, bytes.length);
    const xored = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      xored[i] = bytes[i] ^ mask[i];
    }
    let bin = '';
    for (let i = 0; i < xored.length; i++) {
      bin += String.fromCharCode(xored[i]);
    }
    return {
      salt,
      payload: btoa(bin),
      drawnAt: new Date().toISOString()
    };
  }

  function decodeDraw(drawObj) {
    if (!drawObj || !drawObj.salt || !drawObj.payload) return null;
    try {
      const bin = atob(drawObj.payload);
      const xored = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        xored[i] = bin.charCodeAt(i);
      }
      const mask = saltStream(drawObj.salt, xored.length);
      const bytes = new Uint8Array(xored.length);
      for (let i = 0; i < xored.length; i++) {
        bytes[i] = xored[i] ^ mask[i];
      }
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
  }

  function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function isExcluded(aId, bId, exclusions) {
    return exclusions.some(
      (pair) => (pair[0] === aId && pair[1] === bId) || (pair[0] === bId && pair[1] === aId)
    );
  }

  function generateDerangement(participants, exclusions) {
    if (participants.length < 2) {
      throw new Error('Kura çekmek için en az 2 katılımcı gerekli.');
    }
    const givers = shuffleArray(participants);
    const used = new Set();
    const result = {};

    function backtrack(idx) {
      if (idx === givers.length) return true;
      const giver = givers[idx];
      const candidates = shuffleArray(participants).filter(
        (cand) => cand.id !== giver.id && !used.has(cand.id) && !isExcluded(giver.id, cand.id, exclusions)
      );
      for (const cand of candidates) {
        used.add(cand.id);
        result[giver.id] = cand.id;
        if (backtrack(idx + 1)) return true;
        used.delete(cand.id);
        delete result[giver.id];
      }
      return false;
    }

    if (!backtrack(0)) {
      throw new Error('Bu hariç tutma kurallarıyla geçerli bir kura eşleşmesi bulunamadı. Kuralları gevşetin.');
    }
    return result;
  }

  // ==================== FAST 2-STAGE FACE ENGINE ====================
  const FaceEngine = (() => {
    async function loadModels(onProgress) {
      if (modelsLoaded) return;
      if (modelsLoadingPromise) return modelsLoadingPromise;

      modelsLoadingPromise = (async () => {
        if (typeof faceapi === 'undefined') {
          throw new Error('Yüz tanıma kütüphanesi yüklenemedi. İnternet bağlantını kontrol et.');
        }
        if (faceapi.tf) {
          onProgress?.('Motor hazırlanıyor...');
          try {
            await faceapi.tf.setBackend('webgl');
          } catch {
            try {
              await faceapi.tf.setBackend('cpu');
            } catch {
              // ignore and rely on ready()
            }
          }
          await faceapi.tf.ready();
        }
        onProgress?.('Yüz algılama modeli yükleniyor (1/3)...');
        await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
        onProgress?.('Hızlı yüz hatları modeli yükleniyor (2/3)...');
        await faceapi.nets.faceLandmark68TinyNet.loadFromUri(MODEL_URL);
        onProgress?.('Yüz imza modeli yükleniyor (3/3)...');
        await faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL);
        modelsLoaded = true;
      })().catch((err) => {
        modelsLoadingPromise = null;
        throw err;
      });

      return modelsLoadingPromise;
    }

    async function extractDescriptorFromCanvas(canvas) {
      let detection = await faceapi
        .detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.3 }))
        .withFaceLandmarks(true)
        .withFaceDescriptor();

      if (!detection) {
        detection = await faceapi
          .detectSingleFace(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.2 }))
          .withFaceLandmarks(true)
          .withFaceDescriptor();
      }

      if (!detection || !detection.descriptor) return null;
      return Array.from(detection.descriptor, (v) => Math.round(v * 10000) / 10000);
    }

    async function extractDescriptorFromFile(file) {
      await loadModels();
      const objUrl = URL.createObjectURL(file);
      const canvas = document.createElement('canvas');
      try {
        const img = await new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () => reject(new Error('Görsel okunamadı'));
          image.src = objUrl;
        });

        const maxDim = 800;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
        const cw = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
        const ch = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
        canvas.width = cw;
        canvas.height = ch;
        canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);

        return await extractDescriptorFromCanvas(canvas);
      } finally {
        URL.revokeObjectURL(objUrl);
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    async function extractDescriptorFromVideo(videoEl) {
      await loadModels();
      const canvas = document.createElement('canvas');
      try {
        const vw = videoEl.videoWidth || 640;
        const vh = videoEl.videoHeight || 480;
        const scale = Math.min(1, 800 / Math.max(vw, vh));
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        canvas.getContext('2d').drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        return await extractDescriptorFromCanvas(canvas);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    function euclideanDist(a, b) {
      let sum = 0;
      for (let i = 0; i < a.length; i++) {
        const d = a[i] - b[i];
        sum += d * d;
      }
      return Math.sqrt(sum);
    }

    function findBestMatch(descriptor) {
      const enrolled = state.participants.filter((p) => Array.isArray(p.descriptors) && p.descriptors.length > 0);
      const scores = enrolled.map((p) => {
        let minD = Infinity;
        for (const vec of p.descriptors) {
          const d = euclideanDist(descriptor, vec);
          if (d < minD) minD = d;
        }
        return { participant: p, distance: minD };
      });
      scores.sort((a, b) => a.distance - b.distance);
      return {
        best: scores[0] || null,
        second: scores[1] || null,
        all: scores
      };
    }

    function drawOpticalReticle(canvas, video, detection, locked) {
      const ctx = canvas.getContext('2d');
      const rect = video.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.clearRect(0, 0, w, h);
      if (!detection || !video.videoWidth || !video.videoHeight) return;

      const scale = Math.max(w / video.videoWidth, h / video.videoHeight);
      const drawW = video.videoWidth * scale;
      const drawH = video.videoHeight * scale;
      const offsetX = (w - drawW) / 2;
      const offsetY = (h - drawH) / 2;

      const box = detection.detection.box;
      const bx = box.x * scale + offsetX;
      const by = box.y * scale + offsetY;
      const bw = box.width * scale;
      const bh = box.height * scale;
      const pad = 14;
      const x1 = bx - pad;
      const y1 = by - pad;
      const x2 = bx + bw + pad;
      const y2 = by + bh + pad;
      const arm = Math.min(20, bw * 0.2);

      ctx.strokeStyle = locked ? '#7fc4a0' : '#c7a76c';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(x1, y1 + arm); ctx.lineTo(x1, y1); ctx.lineTo(x1 + arm, y1);
      ctx.moveTo(x2 - arm, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + arm);
      ctx.moveTo(x1, y2 - arm); ctx.lineTo(x1, y2); ctx.lineTo(x1 + arm, y2);
      ctx.moveTo(x2 - arm, y2); ctx.lineTo(x2, y2); ctx.lineTo(x2, y2 - arm);
      ctx.stroke();
    }

    function updateLockRing(progressRatio) {
      const clamped = Math.max(0, Math.min(1, progressRatio));
      const targetOffset = RING_CIRCUMFERENCE * (1 - clamped);
      if (window.gsap) {
        gsap.to('#lockProgress', {
          strokeDashoffset: targetOffset,
          duration: 0.26,
          ease: 'power2.out',
          overwrite: true
        });
      } else {
        $('lockProgress').style.strokeDashoffset = String(targetOffset);
      }
    }

    function updateDebugHud(scores, threshold) {
      const hud = $('debugHud');
      if (!debugHudEnabled) {
        hud.classList.add('hidden');
        return;
      }
      hud.classList.remove('hidden');
      $('debugThresholdReadout').textContent = `Eşik: ${threshold.toFixed(2)}`;
      const rows = $('debugRows');
      rows.innerHTML = '';
      if (!scores || scores.length === 0) {
        rows.innerHTML = '<div class="debug-row"><span>Yüz bekleniyor...</span><span>—</span></div>';
        return;
      }
      scores.forEach((s, idx) => {
        const conf = Math.max(0, Math.min(100, Math.round((1 - s.distance) * 100)));
        const row = document.createElement('div');
        row.className = 'debug-row' + (idx === 0 && s.distance <= threshold ? ' best' : '');
        const nameSpan = document.createElement('span');
        nameSpan.textContent = s.participant.name;
        const valSpan = document.createElement('span');
        valSpan.textContent = `${s.distance.toFixed(3)} (${conf}%)`;
        row.append(nameSpan, valSpan);
        rows.appendChild(row);
      });
    }

    function ptDist(a, b) {
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    function eyeAspectRatio(eye) {
      if (!eye || eye.length < 6) return 0;
      const v1 = ptDist(eye[1], eye[5]);
      const v2 = ptDist(eye[2], eye[4]);
      const h = ptDist(eye[0], eye[3]);
      return h > 0 ? (v1 + v2) / (2 * h) : 0;
    }

    function computeAverageEar(landmarks) {
      if (!landmarks) return 0;
      const left = eyeAspectRatio(landmarks.getLeftEye());
      const right = eyeAspectRatio(landmarks.getRightEye());
      if (left > 0 && right > 0) return (left + right) / 2;
      return left || right || 0;
    }

    function resetLiveness() {
      livenessState = { participant: null, baselineEar: 0, minEar: 1, closedSeen: false, verifyAttempts: 0, startedAt: 0, lastSeenAt: 0 };
    }

    async function runScanCycle() {
      if (!scannerActive || !activeStream) return;
      const video = $('webcam');
      const overlay = $('overlayCanvas');
      let nextDelay = 80;

      if (video && video.readyState >= 2) {
        try {
          if (livenessState.participant) {
            const now = Date.now();
            if (now - livenessState.startedAt > 12000) {
              resetLiveness();
              consecutiveMatches = { id: null, count: 0 };
              updateLockRing(0);
              $('scanStatusPill').classList.remove('locked');
              $('scanStatusText').textContent = 'Göz kırpma zaman aşımı — yüzünü tekrar hizala.';
              setIslandStatus('Kamera aktif / Yüz aranıyor', 'info', true);
            } else {
              const lmDet = await faceapi
                .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.35 }))
                .withFaceLandmarks(true);

              if (!scannerActive) return;

              if (!lmDet) {
                if (now - livenessState.lastSeenAt > 1800) {
                  resetLiveness();
                  consecutiveMatches = { id: null, count: 0 };
                  updateLockRing(0);
                  $('scanStatusPill').classList.remove('locked');
                  $('scanStatusText').textContent = 'Yüz kayboldu, tekrar ortala.';
                }
                nextDelay = 20;
              } else {
                livenessState.lastSeenAt = now;
                drawOpticalReticle(overlay, video, lmDet, true);
                const ear = computeAverageEar(lmDet.landmarks);

                if (ear > 0) {
                  if (!livenessState.closedSeen) {
                    livenessState.baselineEar = Math.max(livenessState.baselineEar * 0.994, ear);
                    const dropRatio = livenessState.baselineEar > 0 ? ear / livenessState.baselineEar : 1;
                    const absDrop = livenessState.baselineEar - ear;
                    if (dropRatio <= 0.88 || absDrop >= 0.022) {
                      livenessState.closedSeen = true;
                      livenessState.minEar = ear;
                      updateLockRing(0.84);
                      SoundEngine.tick();
                      $('scanStatusText').textContent = 'Göz kırpma algılandı — doğrulanıyor...';
                    }
                  } else {
                    livenessState.minEar = Math.min(livenessState.minEar, ear);
                    const reopenFloor = Math.max(livenessState.minEar + 0.014, livenessState.baselineEar * 0.9);
                    if (ear >= reopenFloor || livenessState.verifyAttempts > 0) {
                      const verifyDet = await faceapi
                        .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.4 }))
                        .withFaceLandmarks(true)
                        .withFaceDescriptor();
                      if (!scannerActive) return;
                      const threshold = Number(state.settings?.threshold || 0.52);
                      const verifyMatch = verifyDet ? findBestMatch(verifyDet.descriptor) : null;
                      updateDebugHud(verifyMatch?.all || [], threshold);

                      if (
                        verifyMatch?.best &&
                        verifyMatch.best.participant.id === livenessState.participant.id &&
                        verifyMatch.best.distance <= threshold + 0.02
                      ) {
                        updateLockRing(1);
                        const confirmed = verifyMatch.best.participant;
                        resetLiveness();
                        completeRecognition(confirmed);
                        return;
                      }

                      livenessState.verifyAttempts += 1;
                      if (livenessState.verifyAttempts >= 5) {
                        resetLiveness();
                        consecutiveMatches = { id: null, count: 0 };
                        updateLockRing(0.14);
                        $('scanStatusPill').classList.remove('locked');
                        $('scanStatusText').textContent = 'Yüz eşleşmesi doğrulanamadı, tekrar dene.';
                        nextDelay = 140;
                        if (scannerActive) scanTimer = setTimeout(runScanCycle, nextDelay);
                        return;
                      }
                    }
                  }
                }
                nextDelay = 8;
              }
            }

            if (scannerActive) {
              scanTimer = setTimeout(runScanCycle, nextDelay);
            }
            return;
          }

          // Single-pass face detection + descriptor (cuts per-frame inference latency in half)
          const detection = await faceapi
            .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.42 }))
            .withFaceLandmarks(true)
            .withFaceDescriptor();

          if (!scannerActive) return;

          if (!detection) {
            drawOpticalReticle(overlay, video, null, false);
            consecutiveMatches = { id: null, count: 0 };
            updateLockRing(0);
            $('scanStatusPill').classList.remove('locked');
            $('scanStatusText').textContent = 'Yüzünü çerçevenin ortasına hizala...';
            updateDebugHud([], Number(state.settings?.threshold || 0.52));
            nextDelay = 90;
          } else {
            const threshold = Number(state.settings?.threshold || 0.52);
            const match = findBestMatch(detection.descriptor);
            updateDebugHud(match.all, threshold);

            const best = match.best;
            const second = match.second;
            const marginOk = !second || (second.distance - best.distance >= 0.03) || best.distance <= threshold - 0.05;

            if (best && best.distance <= threshold && marginOk) {
              if (consecutiveMatches.id === best.participant.id) {
                consecutiveMatches.count += 1;
              } else {
                consecutiveMatches = { id: best.participant.id, count: 1 };
              }
              const confidentFirstHit = best.distance <= threshold - 0.025 && marginOk;
              const pct = (confidentFirstHit || consecutiveMatches.count >= 2) ? 0.62 : 0.35;
              updateLockRing(pct);
              drawOpticalReticle(overlay, video, detection, true);
              SoundEngine.tick();
              $('scanStatusPill').classList.add('locked');

              if (confidentFirstHit || consecutiveMatches.count >= 2) {
                const ear = computeAverageEar(detection.landmarks);
                livenessState = {
                  participant: best.participant,
                  baselineEar: ear > 0 ? ear : 0.27,
                  minEar: 1,
                  closedSeen: false,
                  verifyAttempts: 0,
                  startedAt: Date.now(),
                  lastSeenAt: Date.now()
                };
                $('scanStatusText').textContent = `${best.participant.name} bulundu — açmak için göz kırp`;
                setIslandStatus(`${best.participant.name} • Göz kırp`, 'info', true);
                nextDelay = 8;
              } else {
                $('scanStatusText').textContent = `Doğrulanıyor: ${best.participant.name}`;
                setIslandStatus(`Eşleşme: ${best.participant.name}`, 'success', true);
                nextDelay = 35;
              }
            } else {
              consecutiveMatches = { id: null, count: 0 };
              updateLockRing(0.14);
              drawOpticalReticle(overlay, video, detection, false);
              $('scanStatusPill').classList.remove('locked');
              $('scanStatusText').textContent = 'Kayıtlı bir yüzle eşleşmedi, ışığı kontrol et.';
              nextDelay = 120;
            }
          }
        } catch (err) {
          console.warn('Scan cycle error:', err);
          nextDelay = 160;
        }
      }

      if (scannerActive) {
        scanTimer = setTimeout(runScanCycle, nextDelay);
      }
    }

    async function startScanner(options = {}) {
      scanPurpose = options?.purpose === 'admin-auth' ? 'admin-auth' : 'normal';
      if (scanPurpose === 'admin-auth') {
        if (getEnrolledAdmins().length === 0) {
          scanPurpose = 'normal';
          openGodMode();
          return;
        }
      } else {
        const enrolledCount = state.participants.filter((p) => p.descriptors?.length > 0).length;
        if (state.participants.length < 2 || enrolledCount < 2) {
          showToast('Önce Admin Panel üzerinden en az 2 katılımcı ve yüz imzası ekle.', 'error');
          return;
        }
      }

      const frameEl = $('portraitFrame');
      if (frameEl) frameEl.style.transform = '';
      switchActionState('view-scanner');
      switchFrameLayer('stageScanner');
      $('scannerSkeleton').classList.remove('hidden');
      updateLockRing(0);
      consecutiveMatches = { id: null, count: 0 };
      resetLiveness();
      $('scanStatusPill').classList.remove('locked');
      $('scanStatusText').textContent = modelsLoaded ? 'Kamera açılıyor...' : 'Modeller ve kamera hazırlanıyor...';
      setIslandStatus(modelsLoaded ? 'Kamera açılıyor...' : 'Modeller ve kamera hazırlanıyor...', 'info', true);
      updateDebugHud([], Number(state.settings?.threshold || 0.52));

      try {
        if (CloudSync.isEnabled()) {
          CloudSync.pull(activeGroupId).catch(() => {});
        }
        const [, stream] = await Promise.all([
          loadModels((msg) => {
            $('scanStatusText').textContent = msg;
            setIslandStatus(msg, 'info', true);
          }),
          navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
            audio: false
          })
        ]);

        activeStream = stream;
        const video = $('webcam');
        video.srcObject = activeStream;
        await video.play();

        $('scannerSkeleton').classList.add('hidden');
        $('scanStatusText').textContent = scanPurpose === 'admin-auth'
          ? 'Yönetici doğrulaması: Admin yüzünü göster...'
          : 'Yüz aranıyor...';
        setIslandStatus(
          scanPurpose === 'admin-auth' ? 'Admin yüzü bekleniyor' : 'Kamera aktif / Yüz aranıyor',
          'info',
          true
        );
        scannerActive = true;
        scanTimer = setTimeout(runScanCycle, 20);
      } catch (err) {
        stopScanner();
        refreshMainView();
        showToast(err?.message || 'Kamera başlatılamadı. Kamera iznini kontrol et.', 'error');
      }
    }

    function stopScanner() {
      scannerActive = false;
      scanPurpose = 'normal';
      resetLiveness();
      if (scanTimer) {
        clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (activeStream) {
        activeStream.getTracks().forEach((t) => t.stop());
        activeStream = null;
      }
      const video = $('webcam');
      if (video) video.srcObject = null;
      const overlay = $('overlayCanvas');
      if (overlay) {
        overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height);
      }
    }

    return {
      loadModels,
      extractDescriptorFromFile,
      extractDescriptorFromVideo,
      startScanner,
      stopScanner
    };
  })();

  // ==================== VIEW SWITCHING & 2-PHASE FLOW ====================
  function switchActionState(activeId) {
    const el = $(activeId);
    const wasHidden = el ? el.classList.contains('hidden') : true;
    ['view-setup-empty', 'view-ready', 'view-scanner', 'view-reveal', 'view-ideas', 'view-waiting'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== activeId);
    });
    const hideHeroSub = activeId === 'view-ideas' || activeId === 'view-waiting' || activeId === 'view-reveal';
    $('heroSubtitle')?.classList.toggle('hidden', hideHeroSub);
    if (window.gsap && el && wasHidden) {
      gsap.fromTo(el, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.28, ease: 'power2.out', overwrite: true });
    }
  }

  function switchFrameLayer(activeLayerId) {
    const el = $(activeLayerId);
    const wasHidden = el ? el.classList.contains('hidden') : true;
    ['stageSealed', 'stageScanner', 'stageReveal', 'stageIdeaForm', 'stageEnvelopeAnim', 'stageWaitingPool'].forEach((id) => {
      $(id).classList.toggle('hidden', id !== activeLayerId);
    });
    if (window.gsap && el && wasHidden) {
      gsap.fromTo(el, { opacity: 0 }, { opacity: 1, duration: 0.28, ease: 'power2.out', overwrite: true });
    }
  }

  function showRevealCompleteUI() {
    $('revealPromptNote').classList.add('hidden');
    $('revealActions').classList.remove('hidden');
    const nameEl = $('revealRecipientName');
    const realName = nameEl.dataset.realName || nameEl.textContent;
    scrambleText(nameEl, realName);

    if (window.gsap) {
      gsap.fromTo('#revealFlash', { opacity: 0.9, scale: 0.85 }, { opacity: 0, scale: 1.15, duration: 0.75, ease: 'power2.out' });
      gsap.fromTo('#ivoryLetterCard .ivory-inner-rule', { opacity: 0, scale: 0.92, y: 12 }, { opacity: 1, scale: 1, y: 0, duration: 0.42, ease: 'power3.out' });
      gsap.fromTo('#ivoryLetterCard .letter-sheen', { xPercent: -100 }, { xPercent: 480, duration: 0.95, ease: 'power2.inOut', delay: 0.08 });
      gsap.fromTo('#revealActions', { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.28, ease: 'power2.out' });
    }
  }

  function setupRevealForActiveTheme() {
    if (revealTimeline) {
      revealTimeline.kill();
      revealTimeline = null;
    }
    const themeId = getActiveThemeId();
    $('revealPromptNote').textContent = THEMES[themeId].revealPrompt;
    $('revealPromptNote').classList.remove('hidden');
    $('revealActions').classList.add('hidden');

    const overlay = $('scratchOverlay');
    overlay.classList.remove('hidden');
    if (window.gsap) {
      gsap.set('#scratchOverlay', { opacity: 1 });
    }
    const frameEl = $('portraitFrame');
    if (frameEl) frameEl.style.transform = '';
    requestAnimationFrame(() => ScratchCard.initCanvas());
  }

  function updateWaitingPoolUI(giver) {
    const total = state.participants.length;
    const submittedCount = state.participants.filter((p) => hasSubmittedIdeas(p)).length;
    const pct = total > 0 ? Math.round((submittedCount / total) * 100) : 0;

    $('waitingGreeting').textContent = giver ? `Teşekkürler, ${giver.name}` : 'Fikirlerin mühürlendi';
    $('waitingPoolRatio').textContent = `${submittedCount} / ${total} kişi fikir gönderdi`;
    $('waitingProgressFill').style.width = `${pct}%`;

    const pillsWrap = $('waitingStatusPills');
    pillsWrap.innerHTML = '';
    state.participants.forEach((p, idx) => {
      const done = hasSubmittedIdeas(p);
      const pill = document.createElement('span');
      pill.className = 'waiting-pill' + (done ? ' done' : '');
      const icon = document.createElement('i');
      icon.className = done ? 'ph ph-check-circle' : 'ph ph-clock';
      icon.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.textContent = p.name || `Kişi ${idx + 1}`;
      pill.append(icon, label);
      pillsWrap.appendChild(pill);
    });
  }

  function openIdeaFormForGiver(giver) {
    activeParticipantId = giver.id;
    $('ideasGreeting').textContent = `Hoş geldin, ${giver.name}`;
    setIslandStatus(`Kimlik doğrulandı: ${giver.name}`, 'success', true);

    const existing = Array.isArray(giver.ideas) ? giver.ideas : ['', '', ''];
    $('ideaInput1').value = existing[0] || '';
    $('ideaInput2').value = existing[1] || '';
    $('ideaInput3').value = existing[2] || '';
    $('submitIdeasBtn').disabled = false;

    const frameEl = $('portraitFrame');
    if (frameEl) frameEl.style.transform = '';
    switchActionState('view-ideas');
    switchFrameLayer('stageIdeaForm');
    setTimeout(() => $('ideaInput1')?.focus(), 140);
  }

  function openWaitingPoolForGiver(giver) {
    activeParticipantId = giver ? giver.id : activeParticipantId;
    setIslandStatus(
      giver ? `${giver.name} — Kura bekleniyor` : 'Hediye kurası bekleniyor',
      'idle',
      true
    );
    updateWaitingPoolUI(giver);
    const frameEl = $('portraitFrame');
    if (frameEl) frameEl.style.transform = '';
    switchActionState('view-waiting');
    switchFrameLayer('stageWaitingPool');
  }

  function playEnvelopeSendAnimation(giver, ideas) {
    return new Promise((resolve) => {
      if (envelopeTimeline) {
        envelopeTimeline.kill();
        envelopeTimeline = null;
      }

      const listEl = $('envSlipList');
      listEl.innerHTML = '';
      ideas.forEach((txt, idx) => {
        const li = document.createElement('li');
        li.textContent = `${idx + 1}. ${txt}`;
        listEl.appendChild(li);
      });

      const captionEl = $('envAnimCaption');
      captionEl.textContent = 'Yazdıkların zarflanıyor...';

      const frameEl = $('portraitFrame');
      if (frameEl) frameEl.style.transform = '';
      switchFrameLayer('stageEnvelopeAnim');

      if (!window.gsap) {
        SoundEngine.waxStamp();
        setTimeout(() => {
          SoundEngine.envelopeFly();
          fireCelebrationConfetti();
          resolve();
        }, 900);
        return;
      }

      gsap.set('#envWrapper', { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 });
      gsap.set('#envLetterSlip', { y: -62, scale: 0.98, opacity: 1 });
      gsap.set('#envFlap', { rotationX: 175, zIndex: 1 });
      gsap.set('#envWaxSeal', { scale: 2.1, opacity: 0 });
      gsap.set('.env-seal-ring', { scale: 0.65, opacity: 0 });
      gsap.set('.env-spark', { scale: 0.2, opacity: 0, rotation: 0 });
      gsap.set('.env-sheen-bar', { xPercent: -140 });
      gsap.set('.env-aura', { scale: 0.94, opacity: 0.28 });

      envelopeTimeline = gsap.timeline({
        onComplete: () => {
          envelopeTimeline = null;
          resolve();
        }
      });

      envelopeTimeline
        .to('#envLetterSlip', {
          y: -68,
          scale: 1,
          duration: 0.3,
          ease: 'power2.out'
        })
        .add(() => {
          SoundEngine.paperFold();
        })
        .to('#envLetterSlip', {
          y: 14,
          scale: 0.96,
          duration: 0.56,
          ease: 'power2.inOut'
        })
        .set('#envFlap', { zIndex: 4 })
        .to('#envFlap', {
          rotationX: 0,
          duration: 0.46,
          ease: 'power3.inOut'
        })
        .add(() => {
          captionEl.textContent = 'Mühürlendi!';
          SoundEngine.waxStamp();
          if (navigator.vibrate) navigator.vibrate([18, 30]);
        })
        .to('#envWaxSeal', {
          scale: 1,
          opacity: 1,
          duration: 0.34,
          ease: 'back.out(2.2)'
        })
        .to('#envWrapper', {
          scale: 0.965,
          duration: 0.12,
          yoyo: true,
          repeat: 1,
          ease: 'power2.out'
        }, '<')
        .fromTo('.env-seal-ring',
          { scale: 0.65, opacity: 0.9 },
          { scale: 2.25, opacity: 0, duration: 0.55, ease: 'power2.out' },
          '<'
        )
        .fromTo('.env-spark',
          { scale: 0.25, opacity: 0.95, rotation: 0 },
          { scale: 1.25, opacity: 0, rotation: 45, duration: 0.5, stagger: 0.04, ease: 'power2.out' },
          '<'
        )
        .to('.env-aura', {
          scale: 1.08,
          opacity: 0.52,
          duration: 0.45,
          ease: 'power2.out'
        }, '<')
        .to('.env-sheen-bar', {
          xPercent: 380,
          duration: 0.5,
          ease: 'power2.inOut'
        }, '-=0.18')
        .to('#envWrapper', {
          y: 6,
          rotation: 2.5,
          scale: 1.03,
          duration: 0.24,
          ease: 'power1.out'
        }, '<')
        .add(() => {
          captionEl.textContent = 'Ortak havuza gönderildi';
          SoundEngine.envelopeFly();
          if (typeof confetti === 'function') {
            confetti({
              particleCount: 32,
              spread: 68,
              origin: { x: 0.5, y: 0.52 },
              colors: THEMES[getActiveThemeId()].confetti
            });
          }
        })
        .to('#envWrapper', {
          x: 78,
          y: -245,
          rotation: -16,
          scale: 0.4,
          opacity: 0,
          duration: 0.72,
          ease: 'power3.in'
        });
    });
  }

  async function handleIdeaSubmit(e) {
    e.preventDefault();
    if (isIdeaSubmitting) return;

    const giver = state.participants.find((p) => p.id === activeParticipantId);
    if (!giver) {
      showToast('Katılımcı bilgisi bulunamadı.', 'error');
      refreshMainView();
      return;
    }

    const inputs = [$('ideaInput1'), $('ideaInput2'), $('ideaInput3')];
    const ideas = inputs.map((inp) => inp.value.trim());
    const firstEmptyIdx = ideas.findIndex((val) => val.length < 2);
    if (firstEmptyIdx !== -1) {
      showToast('Lütfen 3 hediye fikrini de en az 2 karakterle doldur.', 'error');
      inputs[firstEmptyIdx].focus();
      return;
    }

    isIdeaSubmitting = true;
    $('submitIdeasBtn').disabled = true;
    $('cancelIdeasBtn').disabled = true;

    giver.ideas = ideas;
    giver.ideasSubmitted = true;
    giver.ideasSubmittedAt = new Date().toISOString();

    if (isLocalDraft || !CloudSync.isEnabled()) {
      persistLocalSnapshot();
    }

    const cloudPromise = CloudSync.isEnabled()
      ? CloudSync.pushSubmission(giver.id, ideas)
      : Promise.resolve({ ok: true, localOnly: true });

    await playEnvelopeSendAnimation(giver, ideas);
    const cloudRes = await cloudPromise;

    isIdeaSubmitting = false;
    $('submitIdeasBtn').disabled = false;
    $('cancelIdeasBtn').disabled = false;

    if (CloudSync.isEnabled() && !cloudRes.ok) {
      showToast(`Buluta gönderilemedi (${cloudRes.reason}).`, 'error');
    } else {
      showToast('3 hediye fikrin ortak havuza mühürlendi.', 'success');
    }

    openWaitingPoolForGiver(giver);
  }

  async function completeRecognition(giver) {
    const currentPurpose = scanPurpose;
    const shockwave = $('lockShockwave');
    if (shockwave) {
      shockwave.classList.remove('is-firing');
      void shockwave.offsetWidth;
      shockwave.classList.add('is-firing');
    }
    FaceEngine.stopScanner();
    if (navigator.vibrate) navigator.vibrate([25, 35, 50]);

    if (CloudSync.isEnabled() && Date.now() - lastCloudPullAt > 12000) {
      setIslandStatus('Havuz durumu kontrol ediliyor...', 'info', true);
      await CloudSync.pull();
    }

    const freshGiver = state.participants.find((p) => p.id === giver.id) || giver;
    if (currentPurpose === 'admin-auth') {
      if (freshGiver.isAdmin) {
        SoundEngine.lockSuccess();
        setVerifiedAdminForGroup(activeGroupId, freshGiver.id);
        showToast(`Admin doğrulandı: ${freshGiver.name}`, 'success');
        openGodMode();
      } else {
        showToast(`Erişim reddedildi: ${freshGiver.name} bu grubun admini değil.`, 'error');
        refreshMainView();
      }
      return;
    }

    SoundEngine.lockSuccess();

    if (getAppPhase() === 'draw-ready') {
      fireCelebrationConfetti();
      openRevealForGiver(freshGiver);
      return;
    }

    if (getDrawMode() === 'classic') {
      showToast('Kura henüz çekilmedi, ev sahibi bekleniyor.', 'info');
      refreshMainView();
      return;
    }

    if (hasSubmittedIdeas(freshGiver)) {
      openWaitingPoolForGiver(freshGiver);
    } else {
      openIdeaFormForGiver(freshGiver);
    }
  }

  function getPairingEntry(pairings, giverId) {
    if (!pairings || !pairings[giverId]) return null;
    const raw = pairings[giverId];
    if (typeof raw === 'string') return { receiverId: raw, gift: '' };
    if (raw && typeof raw === 'object' && raw.receiverId) {
      return { receiverId: raw.receiverId, gift: String(raw.gift || '') };
    }
    return null;
  }

  function getSharedGiftPool() {
    return state.participants.flatMap((p) =>
      (Array.isArray(p.ideas) ? p.ideas : [])
        .map((item) => String(item || '').trim())
        .filter(Boolean)
    );
  }

  function updatePoolCountNote() {
    const el = $('poolCountNote');
    if (!el) return;
    if (getDrawMode() === 'classic') {
      el.textContent = 'Klasik mod: Hediye havuzu olmadan doğrudan kime hediye alınacağı çekilir.';
      return;
    }
    const submittedCount = state.participants.filter((p) => hasSubmittedIdeas(p)).length;
    const ideaCount = getSharedGiftPool().length;
    if (ideaCount > 0) {
      el.textContent = `Fikir gönderen: ${submittedCount}/${state.participants.length} kişi • Havuz: ${ideaCount} hediye`;
    } else {
      el.textContent = 'Hediye havuzu henüz boş — katılımcılar yüzlerini okutup fikir gönderebilir';
    }
  }

  function openRevealForGiver(giver) {
    const pairings = decodeDraw(state.draw);
    const entry = getPairingEntry(pairings, giver.id);
    if (!entry) {
      showToast('Bu katılımcı için kura eşleşmesi bulunamadı.', 'error');
      refreshMainView();
      return;
    }
    const receiver = state.participants.find((p) => p.id === entry.receiverId);
    if (!receiver) {
      showToast('Hediye alınacak kişi listede bulunamadı.', 'error');
      refreshMainView();
      return;
    }

    $('verifiedGreeting').textContent = `Hoş geldin, ${giver.name}`;
    const nameEl = $('revealRecipientName');
    nameEl.dataset.realName = receiver.name;
    nameEl.textContent = receiver.name;
    setIslandStatus(`Kimlik doğrulandı: ${giver.name}`, 'success', true);

    const giftBox = $('revealGiftBox');
    const giftIdeaEl = $('revealGiftIdea');
    if (entry.gift && entry.gift.trim()) {
      giftIdeaEl.textContent = entry.gift.trim();
      giftBox.classList.remove('hidden');
    } else {
      giftIdeaEl.textContent = '—';
      giftBox.classList.add('hidden');
    }

    const hintEl = $('revealRecipientHint');
    if (receiver.hint && receiver.hint.trim()) {
      hintEl.textContent = `İpucu: ${receiver.hint.trim()}`;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.classList.add('hidden');
    }

    switchActionState('view-reveal');
    switchFrameLayer('stageReveal');
    setupRevealForActiveTheme();
  }

  function hideAndExitReveal() {
    if (scrambleTimer) {
      clearInterval(scrambleTimer);
      scrambleTimer = null;
    }
    const nameEl = $('revealRecipientName');
    nameEl.dataset.realName = '';
    nameEl.textContent = '—';
    $('revealGiftIdea').textContent = '—';
    $('revealGiftBox').classList.add('hidden');
    $('revealRecipientHint').textContent = '';
    refreshMainView();
  }

  function renderHero() {
    const yr = state.event.year || '2027';
    $('heroYear').textContent = yr;
    $('keepsakeYear').textContent = yr;
    $('heroTitle').textContent = state.event.title || 'Yılbaşı Çekilişi';
    $('heroSubtitle').textContent = state.event.subtitle || DEFAULT_STATE.event.subtitle;

    const chips = $('heroMetaChips');
    chips.innerHTML = '';
    const items = [];
    if (state.event.budget) items.push(`Bütçe: ${state.event.budget}`);
    if (state.event.date) items.push(`Tarih: ${state.event.date}`);
    if (items.length > 0) {
      items.forEach((txt) => {
        const span = document.createElement('span');
        span.textContent = txt;
        chips.appendChild(span);
      });
      chips.classList.remove('hidden');
    } else {
      chips.classList.add('hidden');
    }
  }

  function syncGodReopenButton() {
    $('godReopenBtn').classList.toggle('hidden', !isAdminUnlocked());
  }

  function renderGroupPill() {
    const btn = $('groupSwitcherBtn');
    if (!btn) return;
    const grp = groupRegistry.groups[activeGroupId];
    const name = state.event?.title?.trim() || grp?.name || activeGroupId;
    btn.title = `Grup: ${name}`;
    btn.setAttribute('aria-label', `Gruplarım (${name})`);
  }

  function refreshMainView() {
    applyTheme(getActiveThemeId());
    syncGodReopenButton();
    renderGroupPill();
    renderHero();
    resetIslandToResting();

    const phase = getAppPhase();
    const enrolledCount = state.participants.filter((p) => p.descriptors?.length > 0).length;
    const scanLabelEl = $('startScanLabel');

    activeParticipantId = null;
    switchFrameLayer('stageSealed');

    if (phase === 'draw-ready') {
      if (scanLabelEl) scanLabelEl.textContent = 'Kamerayı aç';
      switchActionState('view-ready');
    } else if (phase === 'collect-ideas') {
      if (scanLabelEl) scanLabelEl.textContent = 'Yüzünü okut ve katıl';
      switchActionState('view-ready');
    } else {
      if (state.participants.length < 2) {
        $('emptyStatusDetail').textContent = 'Ev sahibi henüz katılımcı listesini eklemedi. Bir grup kodun varsa katılabilirsin.';
      } else if (enrolledCount < 2) {
        $('emptyStatusDetail').textContent = 'Katılımcıların yüz imzaları hazırlanıyor.';
      } else {
        $('emptyStatusDetail').textContent = 'Katılımcılar hazır, ev sahibinin gizli kurayı çekmesi bekleniyor.';
      }
      switchActionState('view-setup-empty');
    }
  }

  // ==================== MULTI-GROUP PERSISTENCE ====================
  function loadRegistryFromStorage() {
    try {
      const sUrl = localStorage.getItem(SHARED_SYNC_URL_KEY);
      if (sUrl) sharedSyncUrl = sanitizeSyncUrl(sUrl);
    } catch {
      // ignore
    }

    let reg = null;
    try {
      const raw = localStorage.getItem(GROUP_INDEX_KEY);
      if (raw) reg = JSON.parse(raw);
    } catch {
      reg = null;
    }

    if (reg && typeof reg === 'object' && reg.groups && typeof reg.groups === 'object') {
      groupRegistry = {
        activeGroupId: sanitizeGroupId(reg.activeGroupId) || DEFAULT_GROUP_ID,
        groups: reg.groups
      };
    } else {
      groupRegistry = { activeGroupId: DEFAULT_GROUP_ID, groups: {} };
    }
  }

  function scheduleConfigSync(groupId = activeGroupId) {
    if (!CloudSync.isEnabled() || !isAdminUnlocked()) return;
    pendingSyncGroupId = groupId;
    clearTimeout(configSyncTimer);
    configSyncTimer = setTimeout(() => {
      flushConfigSync(groupId).catch(() => {});
    }, 450);
  }

  async function flushConfigSync(targetGroupId = pendingSyncGroupId || activeGroupId) {
    clearTimeout(configSyncTimer);
    configSyncTimer = null;
    if (!pendingSyncGroupId || !CloudSync.isEnabled()) {
      if (activeConfigPushPromise) {
        return activeConfigPushPromise.catch(() => ({ ok: false }));
      }
      return { ok: true, skipped: true };
    }
    const gid = targetGroupId || pendingSyncGroupId;
    if (pendingSyncGroupId === gid) {
      pendingSyncGroupId = null;
    }
    const run = gid === activeGroupId
      ? CloudSync.pushConfig(gid)
      : Promise.resolve({ ok: true, skipped: true });
    activeConfigPushPromise = run;
    try {
      return await run;
    } finally {
      if (activeConfigPushPromise === run) {
        activeConfigPushPromise = null;
      }
    }
  }

  function saveLocalDraft({ skipCloudSync = false } = {}) {
    isLocalDraft = true;
    persistLocalSnapshot();
    if (!skipCloudSync) {
      scheduleConfigSync(activeGroupId);
    }
    const adminOpen = !$('godModeModal').classList.contains('hidden');
    if (adminOpen) {
      renderGroupPill();
    } else {
      refreshMainView();
    }
  }

  async function switchToGroup(targetGroupId, { roleHint = null, fromJoinModal = false, createIfMissing = false } = {}) {
    const cleanId = sanitizeGroupId(targetGroupId);
    if (!cleanId) {
      showToast('Geçerli bir grup kodu gir.', 'error');
      return false;
    }

    const prevGroupId = activeGroupId;
    if (pendingSyncGroupId === prevGroupId && prevGroupId !== cleanId) {
      await flushConfigSync(prevGroupId);
    }
    drawIsLocalPreview = false;
    const prevState = cloneState(state);
    const prevLocalDraft = isLocalDraft;

    const existingEntry = groupRegistry.groups[cleanId];
    activeGroupId = cleanId;
    groupRegistry.activeGroupId = cleanId;

    if (existingEntry && existingEntry.state) {
      state = normalizeState(existingEntry.state);
      if (!state.settings.syncUrl && sharedSyncUrl) state.settings.syncUrl = sharedSyncUrl;
      isLocalDraft = true;
    } else {
      state = normalizeState({
        ...DEFAULT_STATE,
        event: { ...DEFAULT_STATE.event, title: createIfMissing ? targetGroupId : DEFAULT_STATE.event.title },
        settings: { ...DEFAULT_STATE.settings, syncUrl: sharedSyncUrl }
      });
      isLocalDraft = createIfMissing;
    }

    if (CloudSync.isEnabled()) {
      const res = await CloudSync.pull(cleanId);
      if (fromJoinModal && res.ok && res.empty && !existingEntry) {
        activeGroupId = prevGroupId;
        groupRegistry.activeGroupId = prevGroupId;
        state = prevState;
        isLocalDraft = prevLocalDraft;
        showToast('Bu grup koduna ait kayıtlı bir çekiliş bulunamadı.', 'error');
        return false;
      }
      if (!res.ok && fromJoinModal && !existingEntry) {
        activeGroupId = prevGroupId;
        groupRegistry.activeGroupId = prevGroupId;
        state = prevState;
        isLocalDraft = prevLocalDraft;
        showToast(`Gruba bağlanılamadı: ${res.reason}`, 'error');
        return false;
      }
    } else if (fromJoinModal && !existingEntry) {
      activeGroupId = prevGroupId;
      groupRegistry.activeGroupId = prevGroupId;
      state = prevState;
      isLocalDraft = prevLocalDraft;
      showToast('Yerel test modunda yalnızca mevcut/yeni oluşturduğun gruplara geçebilirsin.', 'error');
      return false;
    }

    const finalRole = roleHint || existingEntry?.role || (isAdminUnlocked() ? 'admin' : 'member');
    groupRegistry.groups[cleanId] = {
      id: cleanId,
      name: String(state.event?.title || cleanId),
      role: finalRole,
      state: cloneState(state),
      updatedAt: new Date().toISOString()
    };
    persistLocalSnapshot();
    setBrowserGroupParam(cleanId);
    refreshMainView();
    if (!$('godModeModal').classList.contains('hidden')) {
      if (!isAdminUnlocked()) {
        closeGodMode();
        showToast('Bu gruba yalnızca kendi admini erişebilir — Yönetici Girişi ile yüz doğrula.', 'info');
      } else {
        renderGodMode();
      }
    }
    return true;
  }

  async function loadInitialState() {
    loadRegistryFromStorage();

    let remoteData = null;
    try {
      const dataUrl = window.location.protocol === 'file:' ? './data.json' : `/yilbasi/data.json?t=${Date.now()}`;
      const res = await fetch(dataUrl, { cache: 'no-store' });
      if (res.ok) {
        remoteData = await res.json();
      }
    } catch (err) {
      console.warn('Could not fetch /yilbasi/data.json:', err);
    }

    if (remoteData?.settings?.syncUrl && !sharedSyncUrl) {
      sharedSyncUrl = sanitizeSyncUrl(remoteData.settings.syncUrl);
      try {
        localStorage.setItem(SHARED_SYNC_URL_KEY, sharedSyncUrl);
      } catch {
        // ignore
      }
    }

    // Legacy single-group storage migration
    if (Object.keys(groupRegistry.groups).length === 0) {
      let legacyRaw = null;
      try {
        legacyRaw = localStorage.getItem(STORAGE_KEY);
      } catch {
        legacyRaw = null;
      }
      if (legacyRaw) {
        try {
          const parsedLegacy = normalizeState(JSON.parse(legacyRaw));
          if (parsedLegacy.settings.syncUrl && !sharedSyncUrl) {
            sharedSyncUrl = parsedLegacy.settings.syncUrl;
          }
          groupRegistry.groups[DEFAULT_GROUP_ID] = {
            id: DEFAULT_GROUP_ID,
            name: parsedLegacy.event?.title || 'Yılbaşı Çekilişi',
            role: 'admin',
            state: parsedLegacy,
            updatedAt: new Date().toISOString()
          };
        } catch {
          // ignore corrupted legacy data
        }
      }
    }

    const urlGroupId = getGroupIdFromUrl();
    const targetGroupId = urlGroupId || groupRegistry.activeGroupId || DEFAULT_GROUP_ID;
    activeGroupId = targetGroupId;
    groupRegistry.activeGroupId = targetGroupId;

    const cached = groupRegistry.groups[targetGroupId];
    if (cached && cached.state) {
      state = normalizeState(cached.state);
      isLocalDraft = true;
    } else if (targetGroupId === DEFAULT_GROUP_ID && remoteData) {
      state = normalizeState(remoteData);
      isLocalDraft = false;
    } else {
      state = normalizeState(DEFAULT_STATE);
      isLocalDraft = false;
    }

    if (sharedSyncUrl && !state.settings.syncUrl) {
      state.settings.syncUrl = sharedSyncUrl;
    }
    if (remoteData?.settings?.firebaseApiKey && !state.settings.firebaseApiKey) {
      state.settings.firebaseApiKey = String(remoteData.settings.firebaseApiKey).trim();
    }

    if (CloudSync.isEnabled()) {
      const res = await CloudSync.pull(targetGroupId);
      if (res.ok && !res.empty) {
        groupRegistry.groups[targetGroupId] = {
          id: targetGroupId,
          name: String(state.event?.title || targetGroupId),
          role: cached?.role || (isAdminUnlocked() ? 'admin' : 'member'),
          state: cloneState(state),
          updatedAt: new Date().toISOString()
        };
        persistLocalSnapshot();
      }
    }

    if (urlGroupId) {
      setBrowserGroupParam(targetGroupId);
    }

    refreshMainView();
    playEntranceChoreography();
    setTimeout(() => {
      if (getAppPhase() !== 'setup') {
        FaceEngine.loadModels().catch(() => {});
      }
    }, 650);
  }

  function normalizeState(raw) {
    const s = cloneState(DEFAULT_STATE);
    if (!raw || typeof raw !== 'object') return s;
    s.version = raw.version || 1;
    s.event = { ...s.event, ...(raw.event || {}) };
    s.settings = { ...s.settings, ...(raw.settings || {}) };
    s.settings.syncUrl = sanitizeSyncUrl(s.settings.syncUrl);
    s.settings.firebaseApiKey = String(s.settings.firebaseApiKey || DEFAULT_FIREBASE_API_KEY).trim();
    s.settings.theme = s.settings.theme === 'gece' ? 'gece' : 'orman';
    s.settings.mode = s.settings.mode === 'classic' ? 'classic' : 'pool';
    s.participants = Array.isArray(raw.participants)
      ? raw.participants.map((p) => {
          const rawIdeas = Array.isArray(p.ideas) ? p.ideas : [];
          const cleanIdeas = [0, 1, 2].map((i) => String(rawIdeas[i] || ''));
          const filledCount = cleanIdeas.filter((x) => x.trim().length > 0).length;
          return {
            id: p.id || makeId(),
            name: String(p.name || ''),
            hint: String(p.hint || ''),
            ideas: cleanIdeas,
            ideasSubmitted: Boolean(p.ideasSubmitted) || filledCount >= 3,
            ideasSubmittedAt: p.ideasSubmittedAt || null,
            isAdmin: Boolean(p.isAdmin),
            descriptors: Array.isArray(p.descriptors) ? p.descriptors : []
          };
        })
      : [];
    s.exclusions = Array.isArray(raw.exclusions) ? raw.exclusions : [];
    s.draw = raw.draw || null;
    return s;
  }

  // ==================== ADMIN PANEL (1ST CODE) & GOD MODE (2ND CODE) ====================
  function switchAdminTab(tabName) {
    document.querySelectorAll('.god-tab').forEach((t) => {
      const isTarget = t.dataset.tab === tabName;
      t.classList.toggle('active', isTarget);
      t.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    document.querySelectorAll('.god-tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    });
  }

  function syncAdminTierUI() {
    const godOpen = isGodUnlocked();
    const verifiedAdmin = getVerifiedAdminParticipant();
    $('godTabBtn')?.classList.toggle('hidden', !godOpen);
    const adminTag = verifiedAdmin ? `Admin (${verifiedAdmin.name})` : 'Admin Panel';
    $('adminPanelBadge').textContent = godOpen ? `${adminTag} • God Mode` : adminTag;
    const grp = groupRegistry.groups[activeGroupId];
    $('godModeTitle').textContent = `Grup Yönetimi — ${state.event?.title?.trim() || grp?.name || activeGroupId}`;
  }

  function validateAdminSetupBeforePublish() {
    const admins = getGroupAdmins();
    if (admins.length === 0) {
      showToast('Zorunlu: En az 1 katılımcıyı Admin olarak işaretlemelisin.', 'error');
      switchAdminTab('participants');
      return false;
    }
    const missingAdminNames = admins.some((p) => !String(p.name || '').trim());
    if (missingAdminNames) {
      showToast('Admin olarak seçtiğin katılımcıların isimlerini doldurmalısın.', 'error');
      switchAdminTab('participants');
      return false;
    }
    const enrolledAdmins = getEnrolledAdmins();
    if (enrolledAdmins.length === 0) {
      showToast('Seçilen admin(ler)den en az birinin yüz imzasını ekle ki yalnızca admin panele erişebilsin.', 'error');
      switchAdminTab('participants');
      return false;
    }
    return true;
  }

  async function requestAdminAccess() {
    if (CloudSync.isEnabled()) {
      await CloudSync.pull(activeGroupId).catch(() => {});
    }
    if (isAdminUnlocked() || getEnrolledAdmins().length === 0) {
      openGodMode();
      return;
    }
    showToast('Bu grupta admin kilidi aktif — yüzünle doğrula ve göz kırp.', 'info');
    FaceEngine.startScanner({ purpose: 'admin-auth' });
  }

  function openGodMode() {
    if (getEnrolledAdmins().length > 0 && !getVerifiedAdminParticipant() && !isGroupInSetupSession()) {
      requestAdminAccess();
      return;
    }
    if (getEnrolledAdmins().length === 0) {
      markGroupInSetupSession(activeGroupId);
    }
    try {
      sessionStorage.setItem(ADMIN_SESSION_KEY, '1');
    } catch {
      // ignore storage failure
    }
    if (!groupRegistry.groups[activeGroupId]) {
      groupRegistry.groups[activeGroupId] = {
        id: activeGroupId,
        name: String(state.event?.title || activeGroupId),
        role: 'admin',
        state: cloneState(state),
        updatedAt: new Date().toISOString()
      };
    } else {
      groupRegistry.groups[activeGroupId].role = 'admin';
    }
    persistLocalSnapshot();

    syncGodReopenButton();
    FaceEngine.stopScanner();
    syncAdminTierUI();
    renderGodMode();
    $('godModeModal').classList.remove('hidden');
    if (window.gsap) {
      gsap.fromTo('.god-sheet', { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.24, ease: 'power2.out' });
    }
    if (CloudSync.isEnabled()) {
      CloudSync.pull(activeGroupId).then((res) => {
        if (res?.ok && res.changed && !$('godModeModal').classList.contains('hidden')) {
          renderGodMode();
          showToast('Bulut verileri güncellendi.', 'info');
        }
      });
    }
  }

  function unlockGodMode() {
    try {
      sessionStorage.setItem(GOD_SESSION_KEY, '1');
    } catch {
      // ignore
    }
    syncAdminTierUI();
    renderDrawTab();
    renderGodTab();
    switchAdminTab('god');
    showToast('God Mode aktif — gizli kontroller açıldı.', 'success');
  }

  function closeGodMode() {
    closeEnrollCam();
    if (pendingSyncGroupId === activeGroupId) {
      flushConfigSync(activeGroupId).catch(() => {});
    }
    $('godModeModal').classList.add('hidden');
    if (state.participants.length > 0 && getGroupAdmins().length === 0) {
      showToast('Hatırlatma: Yayınlamadan önce Katılımcılar sekmesinden en az 1 kişiyi Admin yapmalısın.', 'info');
    }
    refreshMainView();
    playEntranceChoreography();
    setTimeout(() => {
      if (getAppPhase() !== 'setup') {
        FaceEngine.loadModels().catch(() => {});
      }
    }, 650);
  }

  async function lockGodMode() {
    const lockBtn = $('lockGodModeBtn');
    if (lockBtn) lockBtn.disabled = true;
    if (CloudSync.isEnabled() && state.participants.length > 0) {
      if (!pendingSyncGroupId) pendingSyncGroupId = activeGroupId;
      await flushConfigSync(activeGroupId).catch(() => {});
    }
    if (lockBtn) lockBtn.disabled = false;
    try {
      sessionStorage.removeItem(ADMIN_SESSION_KEY);
      sessionStorage.removeItem(GOD_SESSION_KEY);
      sessionStorage.removeItem(ADMIN_VERIFIED_MAP_KEY);
      sessionStorage.removeItem(ADMIN_SETUP_MAP_KEY);
    } catch {
      // ignore
    }
    showAdminPairings = false;
    drawIsLocalPreview = false;
    switchAdminTab('participants');
    closeGodMode();
    showToast('Admin Panel kilitlendi — tekrar açmak için admin yüz doğrulaması gerekir.', 'info');
  }

  function handleKonamiInput(rawKey) {
    const key = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
    const expected = KONAMI_SEQ[konamiIndex];
    if (key === expected) {
      konamiIndex += 1;
    } else {
      konamiIndex = key === KONAMI_SEQ[0] ? 1 : 0;
    }

    if (konamiIndex === KONAMI_SEQ.length) {
      konamiIndex = 0;
      SoundEngine.konamiUnlock();
      const adminModalOpen = !$('godModeModal').classList.contains('hidden');
      if (adminModalOpen) {
        if (isGodUnlocked()) {
          switchAdminTab('god');
          showToast('God Mode zaten aktif.', 'info');
        } else {
          unlockGodMode();
        }
      } else {
        requestAdminAccess();
      }
    }
  }

  async function resetGroupEverywhere(targetGroupId = activeGroupId, displayName = '') {
    const label = displayName || targetGroupId;
    const targetName = targetGroupId === activeGroupId ? (state.event?.title || label) : label;
    const scopeNote = CloudSync.isEnabled() ? 'yerelde ve bulutta' : 'yerelde';
    if (!window.confirm(`"${targetName}" (${targetGroupId}) grubunun katılımcıları, yüz imzaları, fikirleri, ayarları ve kurası ${scopeNote} sıfırlanacak. Devam edilsin mi?`)) {
      return false;
    }

    if (pendingSyncGroupId === targetGroupId) {
      pendingSyncGroupId = null;
      clearTimeout(configSyncTimer);
      configSyncTimer = null;
    }

    if (CloudSync.isEnabled()) {
      const res = await CloudSync.resetAll(targetGroupId);
      if (!res.ok) {
        showToast(`Bulut sıfırlanamadı: ${res.reason}`, 'error');
        return false;
      }
    }

    const verifiedMap = readSessionMap(ADMIN_VERIFIED_MAP_KEY);
    delete verifiedMap[targetGroupId];
    writeSessionMap(ADMIN_VERIFIED_MAP_KEY, verifiedMap);
    markGroupInSetupSession(targetGroupId);

    const fresh = normalizeState({
      ...DEFAULT_STATE,
      settings: {
        ...DEFAULT_STATE.settings,
        syncUrl: CloudSync.getBaseUrl() || state.settings?.syncUrl || ''
      }
    });

    if (targetGroupId === activeGroupId) {
      drawIsLocalPreview = false;
      state = fresh;
      isLocalDraft = false;
      saveLocalDraft({ skipCloudSync: true });
      renderGodMode();
    } else if (groupRegistry.groups[targetGroupId]) {
      groupRegistry.groups[targetGroupId] = {
        ...groupRegistry.groups[targetGroupId],
        name: fresh.event.title,
        state: fresh,
        updatedAt: new Date().toISOString()
      };
      persistLocalSnapshot();
      renderGroupsTab();
    }

    showToast(`"${targetGroupId}" grubu tamamen sıfırlandı.`, 'success');
    return true;
  }

  function renderGodMode() {
    syncAdminTierUI();
    renderParticipantsTab();
    renderGroupsTab();
    renderDrawTab();
    renderGodTab();
  }

  function updateAdminRequirementBar() {
    const bar = $('adminRequirementBar');
    const txt = $('adminRequirementText');
    if (!bar || !txt) return;
    const iconEl = bar.querySelector('i');
    const admins = getGroupAdmins();
    const enrolledAdmins = getEnrolledAdmins();

    if (admins.length === 0) {
      bar.classList.remove('is-ok');
      if (iconEl) iconEl.className = 'ph ph-shield-warning';
      txt.textContent = 'Zorunlu: En az 1 katılımcıyı "Admin yap" ile işaretle ve yüz imzasını ekle. Sonra panele yalnızca o kişi(ler) girebilir.';
    } else if (enrolledAdmins.length === 0) {
      bar.classList.remove('is-ok');
      if (iconEl) iconEl.className = 'ph ph-shield-warning';
      const names = admins.map((a) => a.name.trim() || 'İsimsiz').join(', ');
      txt.textContent = `Admin seçildi (${names}) — Kilit için en az birinin yüz imzasını (Fotoğraf / Kamera) eklemelisin.`;
    } else {
      bar.classList.add('is-ok');
      if (iconEl) iconEl.className = 'ph ph-shield-check';
      const names = enrolledAdmins.map((a) => a.name.trim() || 'Admin').join(', ');
      txt.textContent = `Grup Admini kilitli: ${names} — Admin paneline yalnızca bu yüz(ler) erişebilir.`;
    }
  }

  function renderParticipantsTab() {
    $('createFourTemplateBtn').classList.toggle('hidden', state.participants.length > 0);
    updateAdminRequirementBar();
    const list = $('participantList');
    list.innerHTML = '';

    if (state.participants.length === 0) {
      list.innerHTML = '<p class="muted-sm">Henüz katılımcı yok. Hızlı başlamak için "+ 4 kişi" veya "+ Kişi ekle" butonuna bas.</p>';
      return;
    }

    state.participants.forEach((p, index) => {
      const card = document.createElement('div');
      card.className = 'p-card';

      const top = document.createElement('div');
      top.className = 'p-card-top';

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.placeholder = `Kişi ${index + 1} adı`;
      nameInput.value = p.name;
      nameInput.addEventListener('input', (e) => {
        p.name = e.target.value;
        saveLocalDraft();
        updateAdminRequirementBar();
        syncAdminTierUI();
        renderDrawTab();
        renderGodTab();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'p-delete-btn';
      delBtn.title = 'Katılımcıyı sil';
      delBtn.setAttribute('aria-label', 'Katılımcıyı sil');
      delBtn.innerHTML = '<i class="ph ph-trash" aria-hidden="true"></i>';
      delBtn.addEventListener('click', () => {
        state.participants = state.participants.filter((item) => item.id !== p.id);
        state.exclusions = state.exclusions.filter((pair) => pair[0] !== p.id && pair[1] !== p.id);
        state.draw = null;
        drawIsLocalPreview = false;
        saveLocalDraft();
        renderGodMode();
      });

      top.append(nameInput, delBtn);

      if (!Array.isArray(p.ideas)) p.ideas = ['', '', ''];

      const bottom = document.createElement('div');
      bottom.className = 'p-card-bottom';

      const pillsWrap = document.createElement('div');
      pillsWrap.className = 'p-pills-wrap';

      const vecCount = p.descriptors?.length || 0;
      const vecPill = document.createElement('span');
      vecPill.className = 'vector-pill' + (vecCount === 0 ? ' empty' : '');
      if (vecCount === 0) {
        vecPill.textContent = 'Yüz imzası yok';
      } else if (vecCount < 3) {
        vecPill.textContent = `${vecCount} imza (çalışır • 3-5 önerilir)`;
      } else {
        vecPill.textContent = `${vecCount} yüz imzası (optimal)`;
      }

      const ideaPill = document.createElement('span');
      const submitted = hasSubmittedIdeas(p);
      ideaPill.className = 'idea-status-pill' + (submitted ? ' submitted' : '');
      ideaPill.textContent = submitted ? 'Fikir gönderdi' : 'Fikir bekleniyor';

      pillsWrap.append(vecPill);
      if (getDrawMode() === 'pool') {
        pillsWrap.append(ideaPill);
      }

      const actions = document.createElement('div');
      actions.className = 'p-actions';

      const adminBtn = document.createElement('button');
      adminBtn.type = 'button';
      adminBtn.className = 'btn-outline btn-admin-toggle' + (p.isAdmin ? ' is-admin' : '');
      adminBtn.innerHTML = p.isAdmin
        ? '<i class="ph ph-shield-check" aria-hidden="true"></i><span>Admin</span>'
        : '<i class="ph ph-shield" aria-hidden="true"></i><span>Admin yap</span>';
      adminBtn.addEventListener('click', () => {
        p.isAdmin = !p.isAdmin;
        saveLocalDraft();
        renderParticipantsTab();
        syncAdminTierUI();
      });

      const uploadLabel = document.createElement('label');
      uploadLabel.className = 'btn-brass-sm file-btn';
      uploadLabel.textContent = 'Fotoğraf';
      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/*';
      fileInput.multiple = true;
      fileInput.hidden = true;
      fileInput.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        if (files.length === 0) return;
        const remainingSlots = MAX_DESCRIPTORS_PER_PERSON - (p.descriptors?.length || 0);
        if (remainingSlots <= 0) {
          showToast(`Kişi başına en fazla ${MAX_DESCRIPTORS_PER_PERSON} yüz imzası eklenebilir.`, 'info');
          e.target.value = '';
          return;
        }
        const selectedFiles = files.slice(0, remainingSlots);
        uploadLabel.textContent = 'İşleniyor...';
        let added = 0;
        let failed = 0;
        try {
          await FaceEngine.loadModels((msg) => {
            vecPill.textContent = msg;
          });
          for (const file of selectedFiles) {
            try {
              const desc = await FaceEngine.extractDescriptorFromFile(file);
              if (desc) {
                p.descriptors.push(desc);
                added += 1;
              } else {
                failed += 1;
              }
            } catch {
              failed += 1;
            }
          }
        } catch (err) {
          showToast(err?.message || 'Model yüklenirken hata oluştu.', 'error');
        }
        e.target.value = '';
        saveLocalDraft();
        renderParticipantsTab();
        if (added > 0) {
          showToast(`${p.name || 'Katılımcı'} için ${added} yüz imzası çıkarıldı (toplam ${p.descriptors.length}).`, 'success');
        }
        if (files.length > selectedFiles.length) {
          showToast(`Kişi başına sınır ${MAX_DESCRIPTORS_PER_PERSON} olduğu için ${selectedFiles.length} fotoğraf işlendi.`, 'info');
        }
        if (failed > 0) {
          showToast(`${failed} fotoğrafta net yüz algılanamadı.`, 'error');
        }
      });
      uploadLabel.appendChild(fileInput);

      const camBtn = document.createElement('button');
      camBtn.type = 'button';
      camBtn.className = 'btn-outline';
      camBtn.textContent = 'Kamera';
      camBtn.addEventListener('click', () => openEnrollCam(p));

      actions.append(adminBtn, uploadLabel, camBtn);

      if (submitted && getDrawMode() === 'pool') {
        const resetIdeasBtn = document.createElement('button');
        resetIdeasBtn.type = 'button';
        resetIdeasBtn.className = 'btn-outline';
        resetIdeasBtn.textContent = 'Fikri sıfırla';
        resetIdeasBtn.addEventListener('click', async () => {
          p.ideas = ['', '', ''];
          p.ideasSubmitted = false;
          p.ideasSubmittedAt = null;
          saveLocalDraft();
          if (CloudSync.isEnabled()) {
            await CloudSync.deleteSubmission(p.id);
          }
          renderGodMode();
          showToast(`${p.name || 'Katılımcı'} fikir girişi sıfırlandı.`, 'info');
        });
        actions.appendChild(resetIdeasBtn);
      }

      if (vecCount > 0) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'btn-danger-ghost';
        clearBtn.textContent = 'İmzaları sil';
        clearBtn.addEventListener('click', () => {
          p.descriptors = [];
          saveLocalDraft();
          renderParticipantsTab();
        });
        actions.appendChild(clearBtn);
      }

      bottom.append(pillsWrap, actions);
      card.append(top, bottom);
      list.appendChild(card);
    });
  }

  function renderGroupsTab() {
    const codeInput = $('editGroupCodeInput');
    if (codeInput) codeInput.value = activeGroupId;
    const syncInput = $('cfgSyncUrl');
    if (syncInput) syncInput.value = CloudSync.getBaseUrl();
    const syncStatus = $('cloudSyncStatus');
    if (syncStatus) {
      syncStatus.textContent = CloudSync.isEnabled()
        ? `Bulut senkronizasyonu aktif (${activeGroupId}): ${CloudSync.getBaseUrl()}`
        : 'Boş bırakılırsa yerel test modu (tarayıcı belleği) kullanılır; URL eklenirse tüm telefonlar bu grubu canlı görür.';
    }

    const list = $('adminGroupList');
    if (!list) return;
    list.innerHTML = '';

    const entries = Object.values(groupRegistry.groups).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );

    if (entries.length === 0) {
      list.innerHTML = '<p class="muted-sm">Henüz kayıtlı grup yok. Yukarıdan yeni bir grup oluşturabilirsin.</p>';
      return;
    }

    entries.forEach((entry) => {
      const isCurrent = entry.id === activeGroupId;
      const card = document.createElement('div');
      card.className = 'group-row-card' + (isCurrent ? ' is-active' : '');

      const meta = document.createElement('div');
      meta.className = 'group-row-meta';

      const titleLine = document.createElement('div');
      titleLine.className = 'group-row-title-line';
      const titleEl = document.createElement('strong');
      titleEl.textContent = isCurrent ? (state.event?.title || entry.name || entry.id) : (entry.name || entry.id);

      const roleBadge = document.createElement('span');
      const isRoleAdmin = entry.role === 'admin';
      roleBadge.className = 'group-role-badge' + (isRoleAdmin ? ' admin' : '');
      roleBadge.textContent = isRoleAdmin ? 'Yönetici' : 'Katılımcı';

      titleLine.append(titleEl, roleBadge);

      const count = isCurrent ? state.participants.length : (entry.state?.participants?.length || 0);
      const subEl = document.createElement('span');
      subEl.className = 'group-row-sub mono-num';
      subEl.textContent = `Kod: ${entry.id} • ${count} kişi`;

      meta.append(titleLine, subEl);

      const actions = document.createElement('div');
      actions.className = 'group-row-actions';

      if (!isCurrent) {
        const switchBtn = document.createElement('button');
        switchBtn.type = 'button';
        switchBtn.className = 'btn-outline';
        switchBtn.textContent = 'Geç';
        switchBtn.addEventListener('click', async () => {
          await switchToGroup(entry.id, { roleHint: 'admin' });
          showToast(`${entry.name || entry.id} grubuna geçildi.`, 'success');
        });
        actions.appendChild(switchBtn);
      } else {
        const activeTag = document.createElement('span');
        activeTag.className = 'idea-status-pill submitted';
        activeTag.textContent = 'Aktif';
        actions.appendChild(activeTag);
      }

      const inviteBtn = document.createElement('button');
      inviteBtn.type = 'button';
      inviteBtn.className = 'btn-outline';
      inviteBtn.textContent = 'Linki kopyala';
      inviteBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(getGroupInviteUrl(entry.id));
          showToast('Grup davet linki kopyalandı.', 'success');
        } catch {
          showToast('Link kopyalanamadı.', 'error');
        }
      });
      actions.appendChild(inviteBtn);

      const resetRowBtn = document.createElement('button');
      resetRowBtn.type = 'button';
      resetRowBtn.className = 'btn-danger-ghost';
      resetRowBtn.textContent = 'Sıfırla';
      resetRowBtn.addEventListener('click', async () => {
        resetRowBtn.disabled = true;
        await resetGroupEverywhere(entry.id, entry.name || entry.id);
        resetRowBtn.disabled = false;
      });
      actions.appendChild(resetRowBtn);

      if (entries.length > 1) {
        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'btn-danger-ghost';
        rmBtn.textContent = 'Listeden çıkar';
        rmBtn.addEventListener('click', async () => {
          delete groupRegistry.groups[entry.id];
          if (entry.id === activeGroupId) {
            const nextId = Object.keys(groupRegistry.groups)[0] || DEFAULT_GROUP_ID;
            await switchToGroup(nextId);
          } else {
            persistLocalSnapshot();
            renderGroupsTab();
          }
          showToast('Grup listeden çıkarıldı.', 'info');
        });
        actions.appendChild(rmBtn);
      }

      card.append(meta, actions);
      list.appendChild(card);
    });
  }

  function renderDrawTab() {
    $('cfgTitle').value = state.event.title || '';
    $('cfgBudget').value = state.event.budget || '';
    $('cfgDate').value = state.event.date || '';
    applyTheme(getActiveThemeId());

    const activeMode = getDrawMode();
    document.querySelectorAll('.mode-option[data-mode-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.modeChoice === activeMode);
    });

    const pairings = decodeDraw(state.draw);
    const badge = $('drawStatusBadge');
    const clearBtn = $('clearDrawBtn');
    const runLabel = $('runDrawBtnLabel');
    const pushBtn = $('pushConfigBtn');
    const pushInfoWrap = $('pushConfigInfoWrap');
    if (pushBtn) pushBtn.classList.toggle('hidden', !CloudSync.isEnabled());
    if (pushInfoWrap) pushInfoWrap.classList.toggle('hidden', !CloudSync.isEnabled());
    updatePoolCountNote();
    if (isGodUnlocked()) {
      const noteEl = $('poolCountNote');
      if (noteEl) {
        const prefix = noteEl.textContent ? `${noteEl.textContent} • ` : '';
        noteEl.textContent = `${prefix}God Mode: Kısa tıkla taslak çek, basılı tutarak yayınla.`;
      }
    }

    if (pairings && state.participants.length >= 2 && drawIsLocalPreview) {
      badge.textContent = `Taslak kura hazır (${Object.keys(pairings).length} kişi) — buluta yayınlanmadı`;
      badge.classList.remove('ready');
      clearBtn?.classList.remove('hidden');
      if (runLabel) runLabel.textContent = 'Mevcut kurayı yayınla';
    } else if (pairings && state.participants.length >= 2) {
      badge.textContent = `Adil kura hazır — ${Object.keys(pairings).length} kişi eşleştirildi (gizli)`;
      badge.classList.add('ready');
      clearBtn?.classList.remove('hidden');
      if (runLabel) runLabel.textContent = 'Yeniden kura çek';
    } else if (activeMode === 'pool' && state.participants.filter((p) => Array.isArray(p.descriptors) && p.descriptors.length > 0).length >= 2) {
      const submittedCount = state.participants.filter((p) => p.ideasSubmitted).length;
      badge.textContent = `1. Aşama Aktif — Fikirler Toplanıyor (${submittedCount}/${state.participants.length})`;
      badge.classList.add('ready');
      clearBtn?.classList.add('hidden');
      if (runLabel) runLabel.textContent = 'Gizli kura çek';
    } else {
      badge.textContent = 'Henüz kura çekilmedi';
      badge.classList.remove('ready');
      clearBtn?.classList.add('hidden');
      if (runLabel) runLabel.textContent = 'Gizli kura çek';
    }
  }

  function updateThresholdLabel(val) {
    let desc = 'Dengeli';
    if (val <= 0.46) desc = 'Çok sıkı';
    else if (val >= 0.56) desc = 'Esnek';
    $('thresholdValueLabel').textContent = `${val.toFixed(2)} (${desc})`;
  }

  function computeDrawCycles(participants, pairings) {
    const byId = new Map(participants.map((p) => [p.id, p]));
    const visited = new Set();
    const cycles = [];
    for (const p of participants) {
      if (visited.has(p.id)) continue;
      const entry = getPairingEntry(pairings, p.id);
      if (!entry) continue;
      const cycle = [];
      let currId = p.id;
      const localSeen = new Set();
      while (currId && !localSeen.has(currId) && !visited.has(currId)) {
        localSeen.add(currId);
        const e = getPairingEntry(pairings, currId);
        if (!e) break;
        cycle.push({
          giver: byId.get(currId) || { id: currId, name: '?' },
          receiverId: e.receiverId,
          receiver: byId.get(e.receiverId) || { id: e.receiverId, name: '?' },
          gift: e.gift || ''
        });
        currId = e.receiverId;
      }
      cycle.forEach((step) => visited.add(step.giver.id));
      if (cycle.length > 0) cycles.push(cycle);
    }
    return cycles;
  }

  function getInitials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function buildDrawSchemaCard(participants, pairings) {
    const cycles = computeDrawCycles(participants, pairings);
    const totalEdges = cycles.reduce((sum, c) => sum + c.length, 0);

    const card = document.createElement('div');
    card.className = 'draw-schema-card';

    const head = document.createElement('div');
    head.className = 'draw-schema-head';

    const title = document.createElement('div');
    title.className = 'draw-schema-title';
    title.innerHTML = '<i class="ph ph-graph" aria-hidden="true"></i><span>Kura Akış Şeması</span>';

    const meta = document.createElement('span');
    meta.className = 'draw-schema-meta mono-num';
    meta.textContent = `${cycles.length} Döngü • ${totalEdges} Eşleşme`;
    head.append(title, meta);

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'draw-schema-canvas';

    const cols = cycles.length <= 1 ? 1 : 2;
    const rows = Math.max(1, Math.ceil(cycles.length / cols));
    const cellW = 310;
    const cellH = 266;
    const svgW = cols * cellW;
    const svgH = rows * cellH;

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'draw-schema-svg');
    svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Kura döngü akış şeması');

    const defs = document.createElementNS(svgNS, 'defs');
    [
      ['drawArrowIdle', '#ffffff'],
      ['drawArrowOut', 'var(--accent)'],
      ['drawArrowIn', 'var(--success)']
    ].forEach(([markerId, colorVal]) => {
      const marker = document.createElementNS(svgNS, 'marker');
      marker.setAttribute('id', markerId);
      marker.setAttribute('viewBox', '0 0 10 10');
      marker.setAttribute('refX', '8.2');
      marker.setAttribute('refY', '5');
      marker.setAttribute('markerWidth', '6.5');
      marker.setAttribute('markerHeight', '6.5');
      marker.setAttribute('orient', 'auto-start-reverse');
      const poly = document.createElementNS(svgNS, 'polygon');
      poly.setAttribute('points', '0,1.5 9,5 0,8.5 1.8,5');
      poly.setAttribute('fill', colorVal);
      marker.appendChild(poly);
      defs.appendChild(marker);
    });
    svg.appendChild(defs);

    const nodeEls = [];
    const edgeEls = [];
    const edgeByGiver = new Map();
    const edgeByReceiver = new Map();

    cycles.forEach((cycle, cIdx) => {
      const col = cIdx % cols;
      const row = Math.floor(cIdx / cols);
      const cx = col * cellW + cellW / 2;
      const cy = row * cellH + cellH / 2 + 8;

      if (cycles.length > 1) {
        const cLabel = document.createElementNS(svgNS, 'text');
        cLabel.setAttribute('x', String(cx));
        cLabel.setAttribute('y', String(row * cellH + 20));
        cLabel.setAttribute('text-anchor', 'middle');
        cLabel.setAttribute('class', 'schema-cycle-title');
        cLabel.textContent = `${cIdx + 1}. Döngü (${cycle.length} kişi)`;
        svg.appendChild(cLabel);
      }

      const nodeR = cycle.length > 6 ? 19 : 22;
      const positions = new Map();
      if (cycle.length === 1) {
        positions.set(cycle[0].giver.id, { x: cx, y: cy });
      } else if (cycle.length === 2) {
        positions.set(cycle[0].giver.id, { x: cx - 78, y: cy });
        positions.set(cycle[1].giver.id, { x: cx + 78, y: cy });
      } else {
        const radius = Math.min(92, 56 + cycle.length * 6);
        cycle.forEach((step, idx) => {
          const theta = -Math.PI / 2 + (idx * 2 * Math.PI) / cycle.length;
          positions.set(step.giver.id, {
            x: cx + radius * Math.cos(theta),
            y: cy + radius * Math.sin(theta)
          });
        });
      }

      cycle.forEach((step) => {
        const p1 = positions.get(step.giver.id);
        const p2 = positions.get(step.receiverId);
        if (!p1 || !p2) return;
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const ux = dx / dist;
        const uy = dy / dist;
        const x1 = p1.x + ux * (nodeR + 3);
        const y1 = p1.y + uy * (nodeR + 3);
        const x2 = p2.x - ux * (nodeR + 6);
        const y2 = p2.y - uy * (nodeR + 6);
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2;
        const nx = -dy / dist;
        const ny = dx / dist;
        const curve = cycle.length === 2 ? -50 : 18;
        const qx = mx + nx * curve;
        const qy = my + ny * curve;

        const path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`);
        path.setAttribute('class', 'schema-edge');
        path.setAttribute('marker-end', 'url(#drawArrowIdle)');
        svg.appendChild(path);

        let giftLabel = null;
        if (step.gift && participants.length <= 8) {
          const lx = 0.25 * x1 + 0.5 * qx + 0.25 * x2;
          const ly = 0.25 * y1 + 0.5 * qy + 0.25 * y2 - 5;
          giftLabel = document.createElementNS(svgNS, 'text');
          giftLabel.setAttribute('x', lx.toFixed(1));
          giftLabel.setAttribute('y', ly.toFixed(1));
          giftLabel.setAttribute('text-anchor', 'middle');
          giftLabel.setAttribute('class', 'schema-gift-tag');
          const cleanGift = step.gift.trim();
          giftLabel.textContent = cleanGift.length > 14 ? `${cleanGift.slice(0, 13)}…` : cleanGift;
          svg.appendChild(giftLabel);
        }

        const edgeRecord = {
          giverId: step.giver.id,
          receiverId: step.receiverId,
          step,
          path,
          giftLabel
        };
        edgeEls.push(edgeRecord);
        edgeByGiver.set(step.giver.id, edgeRecord);
        edgeByReceiver.set(step.receiverId, edgeRecord);
      });

      cycle.forEach((step) => {
        const pos = positions.get(step.giver.id);
        if (!pos) return;
        const g = document.createElementNS(svgNS, 'g');
        g.setAttribute('class', 'schema-node' + (step.giver.isAdmin ? ' is-admin' : ''));
        g.setAttribute('tabindex', '0');

        const circle = document.createElementNS(svgNS, 'circle');
        circle.setAttribute('cx', pos.x.toFixed(1));
        circle.setAttribute('cy', pos.y.toFixed(1));
        circle.setAttribute('r', String(nodeR));
        circle.setAttribute('class', 'schema-node-ring');

        const initText = document.createElementNS(svgNS, 'text');
        initText.setAttribute('x', pos.x.toFixed(1));
        initText.setAttribute('y', pos.y.toFixed(1));
        initText.setAttribute('class', 'schema-node-initials');
        initText.textContent = getInitials(step.giver.name);

        const nameLabel = document.createElementNS(svgNS, 'text');
        nameLabel.setAttribute('x', pos.x.toFixed(1));
        nameLabel.setAttribute('y', (pos.y + nodeR + 14).toFixed(1));
        nameLabel.setAttribute('class', 'schema-node-label');
        const fullName = String(step.giver.name || '?').trim();
        nameLabel.textContent = fullName.length > 13 ? `${fullName.slice(0, 12)}…` : fullName;

        g.append(circle, initText, nameLabel);
        svg.appendChild(g);
        nodeEls.push({ id: step.giver.id, step, el: g });
      });
    });

    const detailBar = document.createElement('div');
    detailBar.className = 'draw-schema-detail';
    detailBar.textContent = 'Detay için şemadaki bir kişinin üzerine gel veya dokun.';

    function focusNode(giverId) {
      const outEdge = edgeByGiver.get(giverId);
      const inEdge = edgeByReceiver.get(giverId);

      nodeEls.forEach((n) => {
        n.el.classList.toggle('is-active', n.id === giverId);
        n.el.classList.toggle('is-target', Boolean(outEdge && n.id === outEdge.receiverId));
      });

      edgeEls.forEach((e) => {
        const isOut = outEdge === e;
        const isIn = inEdge === e;
        e.path.classList.toggle('is-out', isOut);
        e.path.classList.toggle('is-in', isIn);
        e.path.classList.toggle('is-dim', Boolean(giverId) && !isOut && !isIn);
        e.path.setAttribute(
          'marker-end',
          isOut ? 'url(#drawArrowOut)' : isIn ? 'url(#drawArrowIn)' : 'url(#drawArrowIdle)'
        );
        if (e.giftLabel) e.giftLabel.classList.toggle('is-out', isOut);
      });

      if (!outEdge) {
        detailBar.textContent = 'Detay için şemadaki bir kişinin üzerine gel veya dokun.';
        return;
      }

      detailBar.innerHTML = '';
      const giverStrong = document.createElement('strong');
      giverStrong.textContent = outEdge.step.giver.name || '?';
      const outSpan = document.createElement('span');
      outSpan.className = 'detail-accent';
      outSpan.textContent = `→ ${outEdge.step.receiver.name || '?'}`;
      detailBar.append(giverStrong, outSpan);

      if (outEdge.step.gift) {
        const giftSpan = document.createElement('span');
        giftSpan.textContent = `Hediye: ${outEdge.step.gift}`;
        detailBar.append(giftSpan);
      }

      if (inEdge) {
        const inSpan = document.createElement('span');
        inSpan.className = 'detail-in';
        inSpan.textContent = `Kendisine alan: ${inEdge.step.giver.name || '?'}`;
        detailBar.append(inSpan);
      }
    }

    nodeEls.forEach((n) => {
      n.el.addEventListener('pointerenter', () => focusNode(n.id));
      n.el.addEventListener('focus', () => focusNode(n.id));
      n.el.addEventListener('click', (e) => {
        e.stopPropagation();
        focusNode(n.id);
      });
    });

    svg.addEventListener('pointerleave', () => focusNode(null));

    canvasWrap.appendChild(svg);
    card.append(head, canvasWrap, detailBar);
    return { card, cycles };
  }

  function buildPreDrawSchemaCard(participants, exclusions) {
    const mode = getDrawMode();
    const submittedCount = participants.filter((p) => hasSubmittedIdeas(p)).length;
    const enrolledCount = participants.filter((p) => (p.descriptors?.length || 0) > 0).length;

    const card = document.createElement('div');
    card.className = 'draw-schema-card';

    const head = document.createElement('div');
    head.className = 'draw-schema-head';

    const title = document.createElement('div');
    title.className = 'draw-schema-title';
    title.innerHTML = '<i class="ph ph-graph" aria-hidden="true"></i><span>Katılımcı Ağı (Kura Önizleme)</span>';

    const meta = document.createElement('span');
    meta.className = 'draw-schema-meta mono-num';
    meta.textContent = mode === 'pool'
      ? `${submittedCount}/${participants.length} Fikir • Kura Bekleniyor`
      : `${enrolledCount}/${participants.length} Yüz • Kura Bekleniyor`;
    head.append(title, meta);

    const canvasWrap = document.createElement('div');
    canvasWrap.className = 'draw-schema-canvas';

    const svgNS = 'http://www.w3.org/2000/svg';
    const svgW = 340;
    const svgH = 258;
    const cx = svgW / 2;
    const cy = svgH / 2 - 4;
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'draw-schema-svg');
    svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Kura öncesi katılımcı şeması');

    const nodeR = participants.length > 6 ? 19 : 22;
    const positions = new Map();
    if (participants.length === 1) {
      positions.set(participants[0].id, { x: cx, y: cy });
    } else if (participants.length === 2) {
      positions.set(participants[0].id, { x: cx - 78, y: cy });
      positions.set(participants[1].id, { x: cx + 78, y: cy });
    } else {
      const radius = Math.min(90, 56 + participants.length * 6);
      participants.forEach((p, idx) => {
        const theta = -Math.PI / 2 + (idx * 2 * Math.PI) / participants.length;
        positions.set(p.id, {
          x: cx + radius * Math.cos(theta),
          y: cy + radius * Math.sin(theta)
        });
      });
    }

    // Subtle preview guide ring connecting neighbors
    if (participants.length >= 2) {
      participants.forEach((p, idx) => {
        const nextP = participants[(idx + 1) % participants.length];
        if (!nextP || nextP.id === p.id) return;
        const p1 = positions.get(p.id);
        const p2 = positions.get(nextP.id);
        const guide = document.createElementNS(svgNS, 'line');
        guide.setAttribute('x1', p1.x.toFixed(1));
        guide.setAttribute('y1', p1.y.toFixed(1));
        guide.setAttribute('x2', p2.x.toFixed(1));
        guide.setAttribute('y2', p2.y.toFixed(1));
        guide.setAttribute('class', 'schema-edge is-preview-link');
        svg.appendChild(guide);
      });
    }

    // Draw exclusion constraints as dashed rose lines
    (Array.isArray(exclusions) ? exclusions : []).forEach((pair) => {
      const p1 = positions.get(pair[0]);
      const p2 = positions.get(pair[1]);
      if (!p1 || !p2) return;
      const line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', p1.x.toFixed(1));
      line.setAttribute('y1', p1.y.toFixed(1));
      line.setAttribute('x2', p2.x.toFixed(1));
      line.setAttribute('y2', p2.y.toFixed(1));
      line.setAttribute('class', 'schema-edge is-excl');
      svg.appendChild(line);
    });

    const detailBar = document.createElement('div');
    detailBar.className = 'draw-schema-detail';
    detailBar.textContent = 'Kura çekildiğinde eşleşme okları burada görünecek. Detay için bir kişiye dokun.';

    const nodeEls = [];
    participants.forEach((p, idx) => {
      const pos = positions.get(p.id);
      if (!pos) return;
      const submitted = hasSubmittedIdeas(p);
      const readyFlag = mode === 'pool' ? submitted : (p.descriptors?.length || 0) > 0;

      const g = document.createElementNS(svgNS, 'g');
      g.setAttribute(
        'class',
        'schema-node' + (p.isAdmin ? ' is-admin' : '') + (readyFlag ? ' is-submitted' : '')
      );
      g.setAttribute('tabindex', '0');

      const circle = document.createElementNS(svgNS, 'circle');
      circle.setAttribute('cx', pos.x.toFixed(1));
      circle.setAttribute('cy', pos.y.toFixed(1));
      circle.setAttribute('r', String(nodeR));
      circle.setAttribute('class', 'schema-node-ring');

      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', (pos.x + nodeR * 0.7).toFixed(1));
      dot.setAttribute('cy', (pos.y - nodeR * 0.7).toFixed(1));
      dot.setAttribute('r', '5');
      dot.setAttribute('fill', readyFlag ? 'var(--success)' : 'var(--accent)');
      dot.setAttribute('class', 'schema-status-dot');

      const initText = document.createElementNS(svgNS, 'text');
      initText.setAttribute('x', pos.x.toFixed(1));
      initText.setAttribute('y', pos.y.toFixed(1));
      initText.setAttribute('class', 'schema-node-initials');
      initText.textContent = getInitials(p.name || `K${idx + 1}`);

      const nameLabel = document.createElementNS(svgNS, 'text');
      nameLabel.setAttribute('x', pos.x.toFixed(1));
      nameLabel.setAttribute('y', (pos.y + nodeR + 14).toFixed(1));
      nameLabel.setAttribute('class', 'schema-node-label');
      const fullName = String(p.name || `Kişi ${idx + 1}`).trim();
      nameLabel.textContent = fullName.length > 13 ? `${fullName.slice(0, 12)}…` : fullName;

      g.append(circle, dot, initText, nameLabel);
      svg.appendChild(g);
      nodeEls.push({ p, el: g });
    });

    function focusPreviewNode(target) {
      nodeEls.forEach((n) => n.el.classList.toggle('is-active', target ? n.p.id === target.id : false));
      if (!target) {
        detailBar.textContent = 'Kura çekildiğinde eşleşme okları burada görünecek. Detay için bir kişiye dokun.';
        return;
      }
      detailBar.innerHTML = '';
      const nameStrong = document.createElement('strong');
      nameStrong.textContent = target.name || 'İsimsiz';
      detailBar.appendChild(nameStrong);

      if (target.isAdmin) {
        const adm = document.createElement('span');
        adm.className = 'detail-accent';
        adm.textContent = 'Admin';
        detailBar.appendChild(adm);
      }
      const vecSpan = document.createElement('span');
      vecSpan.textContent = `Yüz: ${target.descriptors?.length || 0} imza`;
      detailBar.appendChild(vecSpan);

      if (mode === 'pool') {
        const ideaSpan = document.createElement('span');
        const ok = hasSubmittedIdeas(target);
        ideaSpan.className = ok ? 'detail-in' : '';
        ideaSpan.textContent = ok ? 'Fikir gönderdi' : 'Fikir bekleniyor';
        detailBar.appendChild(ideaSpan);
      }
    }

    nodeEls.forEach((n) => {
      n.el.addEventListener('pointerenter', () => focusPreviewNode(n.p));
      n.el.addEventListener('focus', () => focusPreviewNode(n.p));
      n.el.addEventListener('click', (e) => {
        e.stopPropagation();
        focusPreviewNode(n.p);
      });
    });
    svg.addEventListener('pointerleave', () => focusPreviewNode(null));

    canvasWrap.appendChild(svg);
    card.append(head, canvasWrap, detailBar);
    return card;
  }

  function renderGodTab() {
    $('cfgDebugHud').checked = debugHudEnabled;
    const t = Number(state.settings?.threshold || 0.52);
    $('cfgThreshold').value = String(t);
    updateThresholdLabel(t);

    const selA = $('exclA');
    const selB = $('exclB');
    selA.innerHTML = '';
    selB.innerHTML = '';
    state.participants.forEach((p, idx) => {
      const label = p.name.trim() || `Kişi ${idx + 1}`;
      selA.add(new Option(label, p.id));
      selB.add(new Option(label, p.id));
    });
    if (state.participants.length > 1) selB.selectedIndex = 1;

    const exclList = $('exclusionList');
    exclList.innerHTML = '';
    if (state.exclusions.length === 0) {
      exclList.innerHTML = '<span class="muted-sm">Kural eklenmedi — herkes birbirine çıkabilir.</span>';
    } else {
      state.exclusions.forEach((pair, idx) => {
        const pA = state.participants.find((x) => x.id === pair[0]);
        const pB = state.participants.find((x) => x.id === pair[1]);
        if (!pA || !pB) return;
        const chip = document.createElement('span');
        chip.className = 'excl-chip';
        const txt = document.createElement('span');
        txt.textContent = `${pA.name || '?'} / ${pB.name || '?'}`;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.innerHTML = '<i class="ph ph-x" aria-hidden="true"></i>';
        rm.title = 'Kuralı kaldır';
        rm.addEventListener('click', () => {
          state.exclusions.splice(idx, 1);
          state.draw = null;
          saveLocalDraft();
          renderGodMode();
        });
        chip.append(txt, rm);
        exclList.appendChild(chip);
      });
    }

    const pairings = decodeDraw(state.draw);
    const revealBtn = $('toggleRevealPairingsBtn');
    const pairingsBox = $('secretPairingsBox');
    const godMeta = $('godDrawMetaText');
    if (pairings && state.participants.length >= 2) {
      const schemaObj = buildDrawSchemaCard(state.participants, pairings);
      if (godMeta) {
        godMeta.textContent = `${schemaObj.cycles.length} döngüde ${state.participants.length} kişi eşleştirildi.`;
      }
      revealBtn.classList.remove('hidden');
      revealBtn.textContent = showAdminPairings ? 'Şemayı ve eşleşmeleri gizle' : 'Şemayı ve eşleşmeleri göster';
      pairingsBox.classList.toggle('hidden', !showAdminPairings);

      pairingsBox.innerHTML = '';
      if (showAdminPairings) {
        pairingsBox.appendChild(schemaObj.card);
        state.participants.forEach((giver) => {
          const entry = getPairingEntry(pairings, giver.id);
          const rec = entry ? state.participants.find((x) => x.id === entry.receiverId) : null;
          const item = document.createElement('div');
          item.className = 'pairing-item';
          const left = document.createElement('span');
          left.textContent = giver.name || '?';
          const right = document.createElement('strong');
          right.innerHTML = `<i class="ph ph-arrow-right" aria-hidden="true"></i> ${rec ? rec.name : '?'}`;
          item.append(left, right);
          if (entry && entry.gift) {
            const giftEl = document.createElement('span');
            giftEl.className = 'pairing-gift';
            giftEl.textContent = `Hediye: ${entry.gift}`;
            item.appendChild(giftEl);
          }
          pairingsBox.appendChild(item);
        });
      }
    } else {
      revealBtn.classList.add('hidden');
      showAdminPairings = false;
      pairingsBox.innerHTML = '';
      if (state.participants.length > 0) {
        if (godMeta) {
          godMeta.textContent = 'Kura henüz çekilmedi — canlı katılımcı şeması aşağıda görünür.';
        }
        pairingsBox.classList.remove('hidden');
        pairingsBox.appendChild(buildPreDrawSchemaCard(state.participants, state.exclusions));
      } else {
        if (godMeta) {
          godMeta.textContent = 'Şemayı görmek için Katılımcılar sekmesinden kişi ekle.';
        }
        pairingsBox.classList.add('hidden');
      }
    }

    const godSimWrap = $('godSimButtons');
    if (godSimWrap) {
      godSimWrap.innerHTML = '';
      if (state.participants.length === 0) {
        godSimWrap.innerHTML = '<span class="muted-sm">Simülasyon için önce katılımcı ekle.</span>';
      } else {
        state.participants.forEach((p, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn-outline';
          const label = p.name || `Kişi ${idx + 1}`;
          btn.textContent = pairings ? `Kazı-Kazan simüle et: ${label}` : `Fikir girişi: ${label}`;
          btn.addEventListener('click', () => {
            closeGodMode();
            SoundEngine.lockSuccess();
            if (pairings) {
              openRevealForGiver(p);
            } else if (hasSubmittedIdeas(p)) {
              openWaitingPoolForGiver(p);
            } else {
              openIdeaFormForGiver(p);
            }
          });
          godSimWrap.appendChild(btn);
        });
      }
    }
  }

  function renderGroupModal() {
    const list = $('myGroupsList');
    if (!list) return;
    list.innerHTML = '';

    const entries = Object.values(groupRegistry.groups).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );

    if (entries.length === 0) {
      list.innerHTML = '<p class="muted-sm">Henüz katıldığın bir grup yok. Yukarıdan grup kodu girerek katılabilirsin.</p>';
      return;
    }

    entries.forEach((entry) => {
      const isCurrent = entry.id === activeGroupId;
      const card = document.createElement('div');
      card.className = 'group-row-card' + (isCurrent ? ' is-active' : '');

      const meta = document.createElement('div');
      meta.className = 'group-row-meta';

      const titleLine = document.createElement('div');
      titleLine.className = 'group-row-title-line';
      const titleEl = document.createElement('strong');
      titleEl.textContent = isCurrent ? (state.event?.title || entry.name || entry.id) : (entry.name || entry.id);

      const roleBadge = document.createElement('span');
      const isRoleAdmin = entry.role === 'admin';
      roleBadge.className = 'group-role-badge' + (isRoleAdmin ? ' admin' : '');
      roleBadge.textContent = isRoleAdmin ? 'Yönetici' : 'Katılımcı';

      titleLine.append(titleEl, roleBadge);

      const count = isCurrent ? state.participants.length : (entry.state?.participants?.length || 0);
      const subEl = document.createElement('span');
      subEl.className = 'group-row-sub mono-num';
      subEl.textContent = `Kod: ${entry.id} • ${count} kişi`;
      meta.append(titleLine, subEl);

      const actions = document.createElement('div');
      actions.className = 'group-row-actions';
      if (isCurrent) {
        const tag = document.createElement('span');
        tag.className = 'idea-status-pill submitted';
        tag.textContent = 'Seçili';
        actions.appendChild(tag);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-outline';
        btn.textContent = 'Aç';
        btn.addEventListener('click', async () => {
          await switchToGroup(entry.id);
          $('groupModal').classList.add('hidden');
          showToast(`${entry.name || entry.id} grubu açıldı.`, 'success');
        });
        actions.appendChild(btn);
      }

      card.append(meta, actions);
      list.appendChild(card);
    });
  }

  function openGroupModal() {
    $('joinGroupCodeInput').value = '';
    renderGroupModal();
    $('groupModal').classList.remove('hidden');
  }

  // ==================== LIVE CAMERA ENROLLMENT ====================
  async function openEnrollCam(participant) {
    enrollTargetId = participant.id;
    $('enrollTargetLabel').textContent = `${participant.name || 'Katılımcı'} için canlı yüz imzası çıkarılacak (fotoğraf saklanmaz).`;
    $('enrollStatusText').textContent = 'Kamera açılıyor...';
    $('enrollCamModal').classList.remove('hidden');

    try {
      await FaceEngine.loadModels((m) => {
        $('enrollStatusText').textContent = m;
      });
      enrollStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      const vid = $('enrollVideo');
      vid.srcObject = enrollStream;
      await vid.play();
      $('enrollStatusText').textContent = 'Yüzünü çemberin içine al ve yakala butonuna bas.';
    } catch (err) {
      closeEnrollCam();
      showToast(err?.message || 'Kamera açılamadı.', 'error');
    }
  }

  function closeEnrollCam() {
    if (enrollStream) {
      enrollStream.getTracks().forEach((t) => t.stop());
      enrollStream = null;
    }
    const vid = $('enrollVideo');
    if (vid) vid.srcObject = null;
    enrollTargetId = null;
    $('enrollCamModal').classList.add('hidden');
  }

  // ==================== EVENT BINDINGS ====================
  function bindEvents() {
    $('soundToggle').addEventListener('click', () => SoundEngine.toggleMute());
    $('godReopenBtn').addEventListener('click', requestAdminAccess);
    $('lockGodModeBtn').addEventListener('click', lockGodMode);
    $('groupSwitcherBtn').addEventListener('click', openGroupModal);
    $('openGroupJoinBtn').addEventListener('click', openGroupModal);
    $('closeGroupModalBtn').addEventListener('click', () => $('groupModal').classList.add('hidden'));
    $('openAdminAccessBtn')?.addEventListener('click', () => {
      $('groupModal').classList.add('hidden');
      requestAdminAccess();
    });

    $('pushConfigInfoBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      $('pushConfigInfoWrap')?.classList.toggle('is-open');
    });
    document.addEventListener('click', (e) => {
      const wrap = $('pushConfigInfoWrap');
      if (wrap && !wrap.contains(e.target)) {
        wrap.classList.remove('is-open');
      }
    });

    $('joinGroupForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const rawCode = $('joinGroupCodeInput').value;
      const parsedInvite = extractInviteParams(rawCode);
      const cleanId = parsedInvite.groupId;
      if (!cleanId) {
        showToast('Geçerli bir grup kodu veya davet linki gir.', 'error');
        return;
      }
      if (parsedInvite.key) {
        setGroupKey(cleanId, parsedInvite.key);
      }
      $('joinGroupSubmitBtn').disabled = true;
      const ok = await switchToGroup(cleanId, { fromJoinModal: true });
      $('joinGroupSubmitBtn').disabled = false;
      if (ok) {
        $('groupModal').classList.add('hidden');
        showToast(`${state.event?.title || cleanId} grubuna geçildi.`, 'success');
      }
    });

    // Subtle page-wide mouse-follow ambient glow (rAF-throttled, desktop/fine pointer only)
    if (window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
      let glowRaf = null;
      let gx = 0;
      let gy = 0;
      window.addEventListener('pointermove', (e) => {
        gx = e.clientX;
        gy = e.clientY;
        if (glowRaf) return;
        glowRaf = requestAnimationFrame(() => {
          document.documentElement.style.setProperty('--cx', `${gx.toFixed(0)}px`);
          document.documentElement.style.setProperty('--cy', `${gy.toFixed(0)}px`);
          glowRaf = null;
        });
      }, { passive: true });
    }

    // Holographic spotlight sheen + 3D tilt across card frame (disabled while scanning, scratching, or entering ideas)
    const frame = $('portraitFrame');
    if (frame) {
      frame.addEventListener('pointermove', (e) => {
        const busyFrame =
          !$('stageScanner').classList.contains('hidden') ||
          !$('stageIdeaForm').classList.contains('hidden') ||
          !$('stageEnvelopeAnim').classList.contains('hidden') ||
          !$('stageWaitingPool').classList.contains('hidden') ||
          (!$('stageReveal').classList.contains('hidden') && !$('scratchOverlay').classList.contains('hidden'));
        if (busyFrame) return;
        const r = frame.getBoundingClientRect();
        const px = ((e.clientX - r.left) / r.width) * 100;
        const py = ((e.clientY - r.top) / r.height) * 100;
        frame.style.setProperty('--mx', `${px.toFixed(1)}%`);
        frame.style.setProperty('--my', `${py.toFixed(1)}%`);
        const rx = ((py - 50) / 50) * -4;
        const ry = ((px - 50) / 50) * 4;
        frame.style.transform = `rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
      });
      frame.addEventListener('pointerleave', () => {
        frame.style.transform = '';
      });
    }

    document.querySelectorAll('.theme-option[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.themeChoice;
        state.settings.theme = chosen;
        applyTheme(chosen);
        saveLocalDraft();
      });
    });

    document.querySelectorAll('.mode-option[data-mode-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chosen = btn.dataset.modeChoice === 'classic' ? 'classic' : 'pool';
        if (chosen === getDrawMode()) return;
        if (state.draw && !window.confirm('Çekiliş modunu değiştirince mevcut kura sıfırlanır. Devam edilsin mi?')) {
          return;
        }
        state.settings.mode = chosen;
        if (state.draw) state.draw = null;
        saveLocalDraft();
        renderGodMode();
        showToast(
          chosen === 'classic'
            ? 'Klasik kura modu seçildi (hediye havuzu olmadan).'
            : 'Ortak hediye havuzu modu seçildi.',
          'info'
        );
      });
    });

    // Tactile click ripple on primary & outline buttons
    document.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest('.btn-primary-concept, .btn-outline');
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const rip = document.createElement('span');
      rip.className = 'btn-ripple';
      rip.style.left = `${e.clientX - r.left}px`;
      rip.style.top = `${e.clientY - r.top}px`;
      btn.prepend(rip);
      setTimeout(() => rip.remove(), 580);
    });

    window.addEventListener('keydown', (e) => {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      handleKonamiInput(e.key);
    });

    $('startScanBtn').addEventListener('click', () => FaceEngine.startScanner());
    $('cancelScanBtn').addEventListener('click', () => {
      FaceEngine.stopScanner();
      refreshMainView();
    });

    $('hideExitBtn').addEventListener('click', hideAndExitReveal);
    $('participantIdeaForm').addEventListener('submit', handleIdeaSubmit);
    $('cancelIdeasBtn').addEventListener('click', () => {
      if (isIdeaSubmitting) return;
      refreshMainView();
    });
    $('exitWaitingBtn').addEventListener('click', refreshMainView);
    $('refreshPoolBtn').addEventListener('click', async () => {
      const btn = $('refreshPoolBtn');
      const labelSpan = $('refreshPoolLabel');
      btn.disabled = true;
      if (labelSpan) labelSpan.textContent = 'Kontrol ediliyor...';

      if (CloudSync.isEnabled()) {
        await CloudSync.pull();
      }

      btn.disabled = false;
      if (labelSpan) labelSpan.textContent = 'Kura durumunu kontrol et';

      const giver = state.participants.find((p) => p.id === activeParticipantId);
      if (getAppPhase() === 'draw-ready' && giver) {
        SoundEngine.lockSuccess();
        fireCelebrationConfetti();
        showToast('Kura çekildi! Kartın hazır.', 'success');
        openRevealForGiver(giver);
        return;
      }

      updateWaitingPoolUI(giver || null);
      showToast('Kura henüz çekilmedi, beklemede.', 'info');
    });

    ScratchCard.bind();
    bindMagneticButtons();

    $('closeGodModeBtn').addEventListener('click', closeGodMode);
    document.querySelectorAll('.god-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        switchAdminTab(tab.dataset.tab);
      });
    });

    $('copyInviteLinkBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(getGroupInviteUrl(activeGroupId));
        showToast('Davet linki kopyalandı.', 'success');
      } catch {
        showToast('Panoya kopyalama başarısız oldu.', 'error');
      }
    });

    $('renameGroupCodeBtn').addEventListener('click', async () => {
      const raw = $('editGroupCodeInput').value;
      const newId = sanitizeGroupId(raw);
      if (!newId) {
        showToast('Geçerli bir grup kodu gir (harf/rakam/tire).', 'error');
        return;
      }
      if (newId === activeGroupId) {
        setBrowserGroupParam(newId);
        showToast(`URL kodu zaten "?g=${newId}".`, 'info');
        return;
      }
      if (groupRegistry.groups[newId]) {
        showToast('Bu kodla zaten başka bir grubun var.', 'error');
        return;
      }

      const oldId = activeGroupId;
      const btn = $('renameGroupCodeBtn');
      btn.disabled = true;

      moveGroupKey(oldId, newId);
      delete groupRegistry.groups[oldId];
      activeGroupId = newId;
      groupRegistry.activeGroupId = newId;
      persistLocalSnapshot();
      setBrowserGroupParam(newId);

      if (CloudSync.isEnabled()) {
        await CloudSync.pushConfig(newId);
        for (const p of state.participants) {
          if (hasSubmittedIdeas(p)) {
            await CloudSync.pushSubmission(p.id, p.ideas);
          }
        }
        if (state.draw) {
          await CloudSync.pushDraw(state.draw);
        }
        await CloudSync.resetAll(oldId);
      }

      btn.disabled = false;
      renderGodMode();
      renderGroupPill();
      showToast(`URL kodu "?g=${newId}" olarak güncellendi.`, 'success');
    });

    $('createGroupBtn').addEventListener('click', async () => {
      const nameVal = $('newGroupNameInput').value.trim();
      if (!nameVal) {
        showToast('Yeni grup için bir ad gir.', 'error');
        $('newGroupNameInput')?.focus();
        return;
      }
      const adminRaw = $('newGroupAdminsInput')?.value.trim() || '';
      const adminNames = adminRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (adminNames.length === 0) {
        showToast('Zorunlu: En az 1 admin adı gir (birden fazla için virgülle ayır).', 'error');
        $('newGroupAdminsInput')?.focus();
        return;
      }

      const newId = makeGroupId(nameVal);
      if (groupRegistry.groups[newId]) {
        showToast('Aynı kod oluştu, tekrar dene.', 'error');
        return;
      }
      $('newGroupNameInput').value = '';
      if ($('newGroupAdminsInput')) $('newGroupAdminsInput').value = '';
      const freshKey = GroupCrypto.generateKeyString();
      if (freshKey) {
        setGroupKey(newId, freshKey);
      }
      await switchToGroup(newId, { roleHint: 'admin', createIfMissing: true });
      markGroupInSetupSession(newId);
      state.event.title = nameVal;
      state.participants = adminNames.map((adminName) => ({
        id: makeId(),
        name: adminName,
        hint: '',
        ideas: ['', '', ''],
        ideasSubmitted: false,
        ideasSubmittedAt: null,
        isAdmin: true,
        descriptors: []
      }));
      state.draw = null;
      saveLocalDraft();
      if (CloudSync.isEnabled()) {
        await CloudSync.pushConfig(newId);
      }
      renderGodMode();
      switchAdminTab('participants');
      showToast(`"${state.event.title}" oluşturuldu — şimdi admin yüz imzasını ve diğer kişileri ekle.`, 'success');
    });

    $('createFourTemplateBtn').addEventListener('click', () => {
      ['1. Kişi', '2. Kişi', '3. Kişi', '4. Kişi'].forEach((name) => {
        state.participants.push({
          id: makeId(),
          name,
          hint: '',
          ideas: ['', '', ''],
          ideasSubmitted: false,
          ideasSubmittedAt: null,
          isAdmin: false,
          descriptors: []
        });
      });
      state.draw = null;
      saveLocalDraft();
      renderGodMode();
    });

    $('addParticipantBtn').addEventListener('click', () => {
      state.participants.push({
        id: makeId(),
        name: `Kişi ${state.participants.length + 1}`,
        hint: '',
        ideas: ['', '', ''],
        ideasSubmitted: false,
        ideasSubmittedAt: null,
        isAdmin: false,
        descriptors: []
      });
      state.draw = null;
      saveLocalDraft();
      renderGodMode();
    });

    [
      ['cfgTitle', 'title'],
      ['cfgBudget', 'budget'],
      ['cfgDate', 'date']
    ].forEach(([inputId, key]) => {
      $(inputId).addEventListener('input', (e) => {
        state.event[key] = e.target.value;
        saveLocalDraft();
        if (key === 'title') {
          syncAdminTierUI();
          renderGroupsTab();
        }
      });
    });

    $('cfgThreshold').addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      state.settings.threshold = val;
      updateThresholdLabel(val);
      saveLocalDraft();
    });

    $('cfgSyncUrl').addEventListener('input', (e) => {
      state.settings.syncUrl = sanitizeSyncUrl(e.target.value);
      saveLocalDraft();
      const syncStatus = $('cloudSyncStatus');
      if (syncStatus) {
        syncStatus.textContent = CloudSync.isEnabled()
          ? `Bulut senkronizasyonu ayarlandı: ${CloudSync.getBaseUrl()}`
          : 'Boş bırakılırsa yerel test modu (tarayıcı belleği) kullanılır; URL eklenirse 4 telefon fikirleri ve kurayı anlık paylaşır.';
      }
    });

    $('testSyncBtn').addEventListener('click', async () => {
      state.settings.syncUrl = sanitizeSyncUrl($('cfgSyncUrl').value);
      saveLocalDraft();
      if (!CloudSync.isEnabled()) {
        showToast('Önce geçerli bir https:// Firebase Realtime DB URL gir.', 'error');
        return;
      }
      $('testSyncBtn').disabled = true;
      const res = await CloudSync.pull();
      $('testSyncBtn').disabled = false;
      if (res.ok) {
        renderGodMode();
        showToast('Firebase bağlantısı başarılı ve veriler eşitlendi.', 'success');
      } else {
        showToast(`Bağlantı hatası: ${res.reason}`, 'error');
      }
    });

    $('pushConfigBtn').addEventListener('click', async () => {
      if (!validateAdminSetupBeforePublish()) return;
      state.settings.syncUrl = sanitizeSyncUrl($('cfgSyncUrl').value);
      saveLocalDraft();
      if (!CloudSync.isEnabled()) {
        showToast('Önce geçerli bir https:// Firebase Realtime DB URL gir.', 'error');
        return;
      }
      $('pushConfigBtn').disabled = true;
      const res = await CloudSync.pushConfig();
      $('pushConfigBtn').disabled = false;
      if (res.ok) {
        showToast('Katılımcılar, yüz imzaları ve ayarlar buluta yayınlandı.', 'success');
      } else {
        showToast(`Buluta yayınlanamadı: ${res.reason}`, 'error');
      }
    });

    $('addExclusionBtn').addEventListener('click', () => {
      const a = $('exclA').value;
      const b = $('exclB').value;
      if (!a || !b || a === b) {
        showToast('İki farklı kişi seçmelisin.', 'error');
        return;
      }
      if (isExcluded(a, b, state.exclusions)) {
        showToast('Bu kural zaten ekli.', 'info');
        return;
      }
      state.exclusions.push([a, b]);
      state.draw = null;
      saveLocalDraft();
      renderGodMode();
    });

    async function executeDrawAction({ publish }) {
      try {
        if (publish && !validateAdminSetupBeforePublish()) return;
        const missingName = state.participants.some((p) => !p.name.trim());
        if (missingName) {
          showToast('Tüm katılımcıların ismini doldurmalısın.', 'error');
          return;
        }
        if (state.participants.length < 2) {
          showToast('Kura çekmek için en az 2 katılımcı gerekir.', 'error');
          return;
        }
        const usePool = getDrawMode() === 'pool';
        const sharedPool = usePool ? shuffleArray(getSharedGiftPool()) : [];
        if (publish && usePool && sharedPool.length === 0) {
          showToast('Ortak Hediye Havuzu modunda önce katılımcılar fikir göndermeli. Havuzsuz çekiliş için Klasik Kura modunu seçebilirsin.', 'error');
          return;
        }
        if (publish && usePool) {
          const submittedCount = state.participants.filter((p) => p.ideasSubmitted).length;
          if (submittedCount < state.participants.length) {
            const proceed = window.confirm(
              `Şu ana kadar ${submittedCount}/${state.participants.length} kişi hediye fikri gönderdi (${sharedPool.length} fikir). Yine de 2. aşamaya geçip kurayı yayınlamak istiyor musun?`
            );
            if (!proceed) return;
          }
        }

        let finalPairings = null;
        if (publish && drawIsLocalPreview) {
          const existingPreview = decodeDraw(state.draw);
          if (existingPreview && Object.keys(existingPreview).length >= state.participants.length) {
            finalPairings = existingPreview;
            if (usePool && sharedPool.length > 0) {
              const giversShuffled = shuffleArray(state.participants);
              giversShuffled.forEach((giver, idx) => {
                if (finalPairings[giver.id] && !finalPairings[giver.id].gift) {
                  finalPairings[giver.id].gift = sharedPool[idx] || '';
                }
              });
            }
          }
        }

        if (!finalPairings) {
          const receiverMap = generateDerangement(state.participants, state.exclusions);
          const giversShuffled = shuffleArray(state.participants);
          finalPairings = {};
          giversShuffled.forEach((giver, idx) => {
            finalPairings[giver.id] = {
              receiverId: receiverMap[giver.id],
              gift: usePool ? (sharedPool[idx] || '') : ''
            };
          });
        }

        state.draw = encodeDraw(finalPairings);
        drawIsLocalPreview = !publish;
        showAdminPairings = !publish;
        saveLocalDraft({ skipCloudSync: !publish });

        if (publish && CloudSync.isEnabled()) {
          await CloudSync.pushConfig();
          const pushRes = await CloudSync.pushDraw(state.draw);
          if (!pushRes.ok) {
            showToast(`Kura çekildi ama buluta yazılamadı (${pushRes.reason}).`, 'error');
          }
        }
        renderGodMode();
        if (!publish) {
          showToast('Önizleme kurası çekildi (yayınlanmadı) — God Mode şemasından inceleyebilirsin.', 'info');
        } else {
          showToast(
            sharedPool.length > 0
              ? `Adil kura ve ${sharedPool.length} hediyelik havuz eşleşmesi yayınlandı.`
              : 'Adil kura başarıyla yayınlandı.',
            'success'
          );
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    }

    const HOLD_DRAW_MS = 1050;
    const runDrawBtn = $('runDrawBtn');
    let drawHoldTimer = null;
    let drawPointerActive = false;
    let drawHoldDone = false;

    function cancelDrawHold() {
      drawPointerActive = false;
      clearTimeout(drawHoldTimer);
      drawHoldTimer = null;
      runDrawBtn.classList.remove('is-holding');
    }

    runDrawBtn.addEventListener('pointerdown', (e) => {
      if (e.button && e.button !== 0) return;
      if (runDrawBtn.disabled) return;
      drawPointerActive = true;
      drawHoldDone = false;
      runDrawBtn.classList.add('is-holding');
      clearTimeout(drawHoldTimer);
      drawHoldTimer = setTimeout(() => {
        if (!drawPointerActive) return;
        drawHoldDone = true;
        cancelDrawHold();
        SoundEngine.tick();
        executeDrawAction({ publish: true });
      }, HOLD_DRAW_MS);
    });

    runDrawBtn.addEventListener('pointerup', () => {
      if (!drawPointerActive) return;
      const didComplete = drawHoldDone;
      cancelDrawHold();
      if (!didComplete) {
        if (isGodUnlocked()) {
          executeDrawAction({ publish: false });
        } else {
          showToast('Kurayı çekip yayınlamak için butona basılı tut (~1 sn).', 'info');
        }
      }
    });

    ['pointerleave', 'pointercancel'].forEach((evt) => {
      runDrawBtn.addEventListener(evt, cancelDrawHold);
    });

    runDrawBtn.addEventListener('click', (e) => {
      // Keyboard activation (detail === 0) without pointer hold
      if (e.detail === 0) {
        if (isGodUnlocked()) {
          executeDrawAction({ publish: false });
        } else {
          showToast('Kurayı çekip yayınlamak için butona basılı tut (~1 sn).', 'info');
        }
      }
    });

    $('clearDrawBtn').addEventListener('click', async () => {
      const wasPreviewOnly = drawIsLocalPreview;
      state.draw = null;
      drawIsLocalPreview = false;
      showAdminPairings = false;
      saveLocalDraft({ skipCloudSync: wasPreviewOnly });
      if (!wasPreviewOnly && CloudSync.isEnabled()) {
        await CloudSync.pushDraw(null);
      }
      renderGodMode();
      showToast('Kura sıfırlandı; 1. aşama (fikir toplama) tekrar aktif.', 'info');
    });

    $('toggleRevealPairingsBtn').addEventListener('click', () => {
      showAdminPairings = !showAdminPairings;
      renderGodTab();
    });

    $('cfgDebugHud').addEventListener('change', (e) => {
      debugHudEnabled = e.target.checked;
    });

    $('downloadJsonBtn').addEventListener('click', () => {
      const exportData = cloneState(state);
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'data.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('data.json indirildi.', 'success');
    });

    $('copyJsonBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(state, null, 2));
        showToast('JSON panoya kopyalandı.', 'success');
      } catch {
        showToast('Panoya kopyalama başarısız oldu.', 'error');
      }
    });

    $('importJsonInput').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        state = normalizeState(JSON.parse(text));
        saveLocalDraft();
        renderGodMode();
        showToast('data.json başarıyla içe aktarıldı.', 'success');
      } catch {
        showToast('Geçersiz JSON dosyası.', 'error');
      }
      e.target.value = '';
    });

    $('resetLocalDraftBtn').addEventListener('click', async () => {
      delete groupRegistry.groups[activeGroupId];
      try {
        localStorage.setItem(GROUP_INDEX_KEY, JSON.stringify(groupRegistry));
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // ignore
      }
      isLocalDraft = false;
      await loadInitialState();
      renderGodMode();
      showToast(
        CloudSync.isEnabled()
          ? 'Yerel taslak temizlendi ve bulutla eşitlendi (tam sıfırlama için "Grubu Sıfırla" kullan).'
          : 'Yerel taslak temizlendi.',
        'info'
      );
    });

    $('resetActiveGroupBtn')?.addEventListener('click', async () => {
      const btn = $('resetActiveGroupBtn');
      btn.disabled = true;
      await resetGroupEverywhere(activeGroupId);
      btn.disabled = false;
    });

    $('resetCloudBtn').addEventListener('click', async () => {
      if (!CloudSync.isEnabled()) {
        showToast('Bulut URL tanımlı değil.', 'error');
        return;
      }
      $('resetCloudBtn').disabled = true;
      await resetGroupEverywhere(activeGroupId);
      $('resetCloudBtn').disabled = false;
    });

    $('closeEnrollCamBtn').addEventListener('click', closeEnrollCam);
    $('cancelEnrollBtn').addEventListener('click', closeEnrollCam);
    $('captureEnrollBtn').addEventListener('click', async () => {
      const target = state.participants.find((p) => p.id === enrollTargetId);
      const vid = $('enrollVideo');
      if (!target || !vid || vid.readyState < 2) return;
      if ((target.descriptors?.length || 0) >= MAX_DESCRIPTORS_PER_PERSON) {
        showToast(`Kişi başına en fazla ${MAX_DESCRIPTORS_PER_PERSON} yüz imzası eklenebilir.`, 'info');
        closeEnrollCam();
        return;
      }
      $('enrollStatusText').textContent = 'Yüz vektörü çıkarılıyor...';
      try {
        const desc = await FaceEngine.extractDescriptorFromVideo(vid);
        if (!desc) {
          $('enrollStatusText').textContent = 'Net yüz algılanamadı, ışığa dönüp tekrar dene.';
          return;
        }
        target.descriptors.push(desc);
        saveLocalDraft();
        renderParticipantsTab();
        showToast(`${target.name || 'Katılımcı'} için canlı yüz imzası eklendi.`, 'success');
        closeEnrollCam();
      } catch (err) {
        $('enrollStatusText').textContent = err?.message || 'Hata oluştu.';
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    loadInitialState();
  });
})();
