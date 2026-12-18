import { soundFX } from './sound.js';
import { voiceAnnouncer } from './voiceAnnouncer.js';
import {
  buildCricketerSvgDataUri,
  getCachedPlayerPhotoUrl,
  getTeamLogoUrl,
  hydratePlayerPhotos,
} from './portraits.js';
import { IPL_FRANCHISES, SET_ORDER } from '../shared/data/franchises.js';
import { IPL_PLAYERS } from '../shared/data/iplPlayers.js';
import { RoomManager } from '../shared/roomManager.js';

const IS_ANDROID_WEBVIEW =
  Boolean(window.AndroidTTS) || location.hostname === 'appassets.androidplatform.net';
const IS_HTTP_ORIGIN =
  !IS_ANDROID_WEBVIEW &&
  (location.protocol === 'http:' || location.protocol === 'https:');
const SERVER_URL_KEY = 'ipl_auction_server_url';
const DEFAULT_CLOUD_SERVER_URL = 'https://ipl-auction-liquid-glass.onrender.com';
const OFFLINE_ONLY_SENTINEL = '__OFFLINE__';

function resolveInitialServerUrl() {
  const saved = localStorage.getItem(SERVER_URL_KEY);
  if (saved === OFFLINE_ONLY_SENTINEL) return '';
  if (saved) return saved;
  return IS_HTTP_ORIGIN ? location.origin : DEFAULT_CLOUD_SERVER_URL;
}

const localRoomManager = new RoomManager();
const localVirtualWs = {
  sendJSON(obj) {
    if (obj.type === 'ERROR') {
      showToast(obj.message);
      return;
    }
    if (obj.type === 'STATE') {
      onRoomStateUpdate(obj.state);
    }
  },
  close() {},
};

const ROLE_LABELS = {
  BAT: 'Batter',
  BOWL: 'Bowler',
  AR: 'All-Rounder',
  WK: 'Wicketkeeper',
};

const FLAG_MAP = {
  India: '🇮🇳',
  Australia: '🇦🇺',
  England: '🏴󠁧󠁢󠁥󠁮󠁧󠁿',
  'South Africa': '🇿🇦',
  'New Zealand': '🇳🇿',
  'West Indies': '🌴',
  Afghanistan: '🇦🇫',
  'Sri Lanka': '🇱🇰',
  Bangladesh: '🇧🇩',
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getClientId() {
  let id = sessionStorage.getItem('ipl_auction_client_id');
  if (!id) {
    id = crypto.randomUUID
      ? crypto.randomUUID()
      : `c-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    sessionStorage.setItem('ipl_auction_client_id', id);
  }
  return id;
}

function formatCr(val) {
  const n = roundCr(Number(val || 0));
  if (n > 0 && n < 1) {
    return `₹${Math.round(n * 100)} Lakhs`;
  }
  return `₹${n.toFixed(2)} Cr`;
}

async function copyTextSafe(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Copy failed');
  return true;
}

function resetClientSession() {
  sessionStorage.removeItem('ipl_auction_room_code');
  voiceAnnouncer.stop();
  localRoomManager.shutdown();
  if (appState.ws) {
    appState.ws.onclose = null;
    appState.ws.close();
  }
  appState.transportMode = 'ONLINE';
  appState.activeSeatTeamId = null;
  appState.room = null;
  appState.ws = null;
  appState.renderedView = null;
  appState.lastBidCount = 0;
  appState.lastPlayerId = null;
  appState.lastSpokenSet = null;
  appState.lastSpokenPlayerKey = null;
  appState.lastSpokenRtmKey = null;
  appState.lastGoingOnceKey = null;
  appState.lastGoingTwiceKey = null;
  appState.lastHammerKey = null;
  appState.openSquadTeamId = null;
  if (newState.roundState === 'PAUSED' && prev?.roundState !== 'PAUSED') {
    voiceAnnouncer.stop();
  }

  appState.lastServerStateAt = 0;
  appState.lastStageSig = null;
  appState.lastTeamsSig = null;
  appState.lastUpNextSig = null;
  appState.lastTimerRenderKey = null;
  appState.staleSyncInFlight = false;
  updateTopNav();
  renderCurrentView();
}

function getServerBase() {
  if (!appState.serverBaseUrl) return '';
  return appState.serverBaseUrl.replace(/\/+$/, '');
}

function getActingTeamId() {
  const r = appState.room;
  if (!r) return null;
  if (r.localMode && appState.activeSeatTeamId) {
    const found = r.teams.find((t) => t.id === appState.activeSeatTeamId && !t.isBot);
    if (found) return found.id;
  }
  return r.myTeamId;
}

function roundCr(val) {
  return Math.round(val * 100) / 100;
}

function computeMaxSafeBid(team, settings) {
  if (!team || !settings) return 0;
  const remainingSlotsAfterThis = Math.max(
    0,
    settings.minSquad - (team.squad.length + 1)
  );
  const reserve = roundCr(remainingSlotsAfterThis * 0.25);
  return Math.max(0, roundCr(team.purseRemaining - reserve));
}

const appState = {
  clientId: getClientId(),
  meta: { franchises: IPL_FRANCHISES, sets: SET_ORDER, totalPlayers: IPL_PLAYERS.length, lanUrls: [] },
  allPlayers: IPL_PLAYERS,
  playersById: new Map(IPL_PLAYERS.map((p) => [p.id, p])),
  serverBaseUrl: resolveInitialServerUrl(),
  connectionState: 'CHECKING', // CHECKING | ONLINE | OFFLINE
  transportMode: 'ONLINE', // ONLINE | LOCAL
  activeSeatTeamId: null,
  room: null,
  ws: null,
  serverClockOffset: 0,
  selectedCreateFranchise: 'RCB',
  selectedJoinFranchise: '',
  draftCreateOwner: 'Manager 1',
  draftCreatePurse: '100',
  draftCreateTimer: '12',
  draftCreateAi: '5',
  draftJoinOwner: '',
  draftJoinCode: '',
  draftPassFriends: '2',
  renderedView: null,
  lastBidCount: 0,
  lastPlayerId: null,
  lastSpokenSet: null,
  lastSpokenPlayerKey: null,
  lastSpokenRtmKey: null,
  lastGoingOnceKey: null,
  lastGoingTwiceKey: null,
  lastHammerKey: null,
  lastReactionId: null,
  lastTickSec: null,
  lastServerStateAt: 0,
  lastStageSig: null,
  lastTeamsSig: null,
  lastUpNextSig: null,
  lastTimerRenderKey: null,
  timerRaf: null,
  staleSyncInFlight: false,
  openSquadTeamId: null,
};

const appRoot = document.getElementById('appRoot');
const navRoomBadge = document.getElementById('navRoomBadge');
const navCodeText = document.getElementById('navCodeText');
const navPhaseText = document.getElementById('navPhaseText');
const toastStack = document.getElementById('toastStack');

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastStack.appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function apiFetch(path, options = {}) {
  const base = getServerBase();
  if (!base) {
    throw new Error('No online server link configured');
  }
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      ...options,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function sendWS(type, payload = {}) {
  if (appState.transportMode === 'LOCAL') {
    const teamAware = new Set([
      'PLACE_BID',
      'PASS_PLAYER',
      'SET_LEADERSHIP',
      'CHAT',
      'UPDATE_TEAM',
    ]);
    const finalPayload =
      teamAware.has(type) && !payload.teamId
        ? { ...payload, teamId: getActingTeamId() }
        : payload;
    localRoomManager.handleMessage(localVirtualWs, { type, ...finalPayload });
    return;
  }
  if (!appState.ws || appState.ws.readyState !== WebSocket.OPEN) {
    showToast('Reconnecting to auction room...');
    if (appState.room && appState.transportMode === 'ONLINE') {
      connectWebSocket(appState.room.code);
    }
    return;
  }
  try {
    appState.ws.send(JSON.stringify({ type, ...payload }));
  } catch {
    if (appState.room && appState.transportMode === 'ONLINE') {
      connectWebSocket(appState.room.code);
    }
  }
}

async function resyncOnlineRoom(roomCode) {
  if (appState.staleSyncInFlight || appState.transportMode !== 'ONLINE' || !roomCode) return;
  appState.staleSyncInFlight = true;
  try {
    const joined = await apiFetch('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ code: roomCode, clientId: appState.clientId }),
    });
    if (appState.transportMode === 'ONLINE') {
      onRoomStateUpdate(joined.state);
      if (!appState.ws || appState.ws.readyState !== WebSocket.OPEN) {
        connectWebSocket(joined.code);
      }
    }
  } catch (err) {
    if (/not found/i.test(err.message || '')) {
      showToast('Online auction room expired or ended on server.');
      resetClientSession();
    }
  } finally {
    appState.staleSyncInFlight = false;
  }
}

let wsConnectTimeout = null;
function connectWebSocket(roomCode, attempt = 0) {
  appState.transportMode = 'ONLINE';
  if (wsConnectTimeout) {
    clearTimeout(wsConnectTimeout);
    wsConnectTimeout = null;
  }
  if (appState.ws) {
    appState.ws.onclose = null;
    appState.ws.onerror = null;
    appState.ws.close();
  }
  const baseStr = getServerBase();
  if (!baseStr) return;
  const base = new URL(baseStr);
  const proto = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${base.host}/ws?room=${encodeURIComponent(
    roomCode
  )}&clientId=${encodeURIComponent(appState.clientId)}`;

  const ws = new WebSocket(wsUrl);
  appState.ws = ws;
  let roomMissing = false;

  wsConnectTimeout = setTimeout(() => {
    if (ws.readyState === WebSocket.CONNECTING) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }, 8000);

  ws.onopen = () => {
    if (wsConnectTimeout) {
      clearTimeout(wsConnectTimeout);
      wsConnectTimeout = null;
    }
  };

  ws.onerror = () => {
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'ERROR') {
      if (/Room no longer exists|not found/i.test(msg.message || '')) {
        roomMissing = true;
        ws.onclose = null;
        ws.close();
        showToast('Online auction room expired or ended on server.');
        resetClientSession();
        return;
      }
      showToast(msg.message);
      return;
    }
    if (msg.type === 'STATE') {
      attempt = 0;
      onRoomStateUpdate(msg.state);
    }
  };

  ws.onclose = () => {
    if (wsConnectTimeout) {
      clearTimeout(wsConnectTimeout);
      wsConnectTimeout = null;
    }
    if (
      !roomMissing &&
      appState.transportMode === 'ONLINE' &&
      appState.room &&
      appState.room.code === roomCode
    ) {
      const delayMs = Math.min(10000, 1500 * Math.pow(1.4, Math.min(attempt, 5)));
      setTimeout(() => {
        if (
          appState.transportMode === 'ONLINE' &&
          appState.room &&
          appState.room.code === roomCode
        ) {
          connectWebSocket(roomCode, attempt + 1);
        }
      }, delayMs);
    }
  };
}

function onRoomStateUpdate(newState) {
  const prev = appState.room;
  appState.lastServerStateAt = Date.now();
  appState.serverClockOffset = (newState.serverNow || Date.now()) - Date.now();
  appState.room = newState;

  sessionStorage.setItem('ipl_auction_room_code', newState.code);

  // Index any players seen in state
  if (newState.currentPlayer) {
    appState.playersById.set(newState.currentPlayer.id, newState.currentPlayer);
  }
  for (const up of newState.upcomingPlayers || []) {
    appState.playersById.set(up.id, up);
  }

  // Sound & Female Voice Auctioneer announcements
  const bidCount = newState.bidHistory ? newState.bidHistory.length : 0;
  const bidIncreased = prev && newState.roundState === 'BIDDING' && bidCount > appState.lastBidCount;
  if (bidIncreased) {
    soundFX.playBid();
    const latestBid = newState.bidHistory[0];
    const bidTeam = newState.teams.find((t) => t.id === latestBid?.teamId);
    if (latestBid && bidTeam) {
      voiceAnnouncer.announceBid(latestBid.amount, bidTeam.franchise.name);
    }
  }
  appState.lastBidCount = bidCount;

  if (newState.phase === 'AUCTION' && newState.roundState === 'BIDDING' && newState.currentPlayer) {
    const pKey = `${newState.roundNumber}-${newState.queueIndex}-${newState.currentPlayer.id}`;
    if (pKey !== appState.lastSpokenPlayerKey) {
      appState.lastSpokenPlayerKey = pKey;
      const isNewSet = newState.currentPlayer.set !== appState.lastSpokenSet;
      if (isNewSet) {
        appState.lastSpokenSet = newState.currentPlayer.set;
        const activeSet = (newState.setBreakdown || []).find((s) => s.active);
        if (activeSet) {
          voiceAnnouncer.announceSet(activeSet.label, activeSet.total);
        }
      }
      voiceAnnouncer.announcePlayer(newState.currentPlayer, isNewSet);
    }
  }

  if (newState.roundState === 'RTM_OFFER' && newState.rtmContext && newState.currentPlayer) {
    const rtmKey = `${newState.roundNumber}-${newState.queueIndex}-RTM`;
    if (rtmKey !== appState.lastSpokenRtmKey) {
      appState.lastSpokenRtmKey = rtmKey;
      const rtmTeam = newState.teams.find((t) => t.id === newState.rtmContext.rtmTeamId);
      if (rtmTeam) {
        voiceAnnouncer.announceRtmOffer(
          rtmTeam.franchise.name,
          newState.currentPlayer.name,
          newState.rtmContext.price
        );
      }
    }
  }

  if (newState.roundState === 'HAMMER' && newState.lastHammerResult) {
    const hKey = `${newState.roundNumber}-${newState.queueIndex}-${newState.lastHammerResult.player?.id}-${newState.lastHammerResult.sold}`;
    if (hKey !== appState.lastHammerKey) {
      appState.lastHammerKey = hKey;
      if (newState.lastHammerResult.sold) soundFX.playSold();
      else soundFX.playUnsold();
      voiceAnnouncer.announceHammer(newState.lastHammerResult);
    }
  }

  if (newState.roundState === 'PAUSED' && prev?.roundState !== 'PAUSED') {
    voiceAnnouncer.stop();
  }

  updateTopNav();
  renderCurrentView(prev, bidIncreased);

  // Check if new reaction arrived for floating overlay
  const lastChat = newState.chat?.[newState.chat.length - 1];
  if (lastChat && lastChat.kind === 'REACTION' && lastChat.id !== appState.lastReactionId) {
    appState.lastReactionId = lastChat.id;
    spawnFloatingReaction(`${lastChat.franchiseShort}: ${lastChat.text}`);
  }

  // Refresh squad modal if open
  if (appState.openSquadTeamId && !document.getElementById('squadModal').hidden) {
    openSquadModal(appState.openSquadTeamId);
  }
}

function spawnFloatingReaction(label) {
  const layer = document.getElementById('floatingReactionsLayer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'floating-react-pill';
  el.style.left = `${14 + Math.random() * 64}%`;
  el.textContent = label;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

function isEffectiveOnline() {
  return appState.connectionState !== 'OFFLINE' && Boolean(getServerBase());
}

function updateServerNavButton() {
  const btn = document.getElementById('onlineServerBtn');
  if (!btn) return;
  if (!getServerBase() || appState.connectionState === 'OFFLINE') {
    btn.textContent = '⚡ Offline';
    btn.title = 'Offline Mode (No online server connected) — click to configure';
  } else if (appState.connectionState === 'ONLINE') {
    btn.textContent = '🟢 Online';
    btn.title = `Connected: ${getServerBase()}`;
  } else {
    btn.textContent = '🟡 Connecting';
    btn.title = `Checking ${getServerBase()}...`;
  }
}

let activeConnectivityProbe = null;
function setConnectionState(nextState, { silent = false } = {}) {
  const prevEffective = isEffectiveOnline();
  const prevState = appState.connectionState;
  appState.connectionState = nextState;
  updateServerNavButton();

  const nextEffective = isEffectiveOnline();
  if (!appState.room && (prevEffective !== nextEffective || prevState !== nextState)) {
    // Capture current draft values before updating Home cards
    const cOwner = document.getElementById('createOwnerInput');
    const cPurse = document.getElementById('createPurseSelect');
    const cTimer = document.getElementById('createTimerSelect');
    const cAi = document.getElementById('createAiSelect');
    const jOwner = document.getElementById('joinOwnerInput');
    const jCode = document.getElementById('joinCodeInput');
    const pFriends = document.getElementById('passFriendsCountSelect');
    if (cOwner) appState.draftCreateOwner = cOwner.value;
    if (cPurse) appState.draftCreatePurse = cPurse.value;
    if (cTimer) appState.draftCreateTimer = cTimer.value;
    if (cAi) appState.draftCreateAi = cAi.value;
    if (jOwner) appState.draftJoinOwner = jOwner.value;
    if (jCode) appState.draftJoinCode = jCode.value;
    if (pFriends) appState.draftPassFriends = pFriends.value;

    appState.renderedView = null;
    renderCurrentView();
    if (!silent && prevState !== 'CHECKING' && prevEffective !== nextEffective) {
      showToast(
        nextEffective
          ? 'Online server connected — switched to Online Mode!'
          : 'No online server connection — switched to Offline Mode!'
      );
    }
  }
}

async function checkServerConnectivity({ timeoutMs = 12000, silent = false } = {}) {
  if (activeConnectivityProbe) return activeConnectivityProbe;
  const base = getServerBase();
  if (!base || navigator.onLine === false) {
    setConnectionState('OFFLINE', { silent });
    return false;
  }

  activeConnectivityProbe = (async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/api/health`, {
        cache: 'no-store',
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setConnectionState('ONLINE', { silent });
      fetch(`${base}/api/meta`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((meta) => {
          if (meta) appState.meta = { ...appState.meta, ...meta };
        })
        .catch(() => {});
      return true;
    } catch {
      clearTimeout(timer);
      setConnectionState('OFFLINE', { silent });
      return false;
    } finally {
      activeConnectivityProbe = null;
    }
  })();

  return activeConnectivityProbe;
}

function updateTopNav() {
  updateServerNavButton();
  const r = appState.room;
  if (!r) {
    navRoomBadge.hidden = true;
    return;
  }
  navRoomBadge.hidden = false;
  navCodeText.textContent = r.localMode ? 'OFFLINE ARENA' : `ROOM: ${r.code}`;
  navPhaseText.textContent =
    r.phase === 'LOBBY'
      ? `${r.teams.length} FRANCHISES`
      : r.phase === 'AUCTION'
      ? `ROUND ${r.roundNumber} • ${r.queueIndex + 1}/${r.queueTotal}`
      : 'FINAL STANDINGS';
}

function renderCurrentView(prevRoom = null, bidIncreased = false) {
  const r = appState.room;
  if (!r) {
    if (appState.renderedView !== 'HOME') {
      appState.renderedView = 'HOME';
      renderHomeView();
    }
    return;
  }

  if (r.phase === 'LOBBY') {
    const preserveInputs = appState.renderedView === 'LOBBY' && prevRoom?.phase === 'LOBBY';
    appState.renderedView = 'LOBBY';
    renderLobbyView(preserveInputs);
  } else if (r.phase === 'AUCTION') {
    if (appState.renderedView !== 'AUCTION') {
      appState.renderedView = 'AUCTION';
      renderArenaShell();
    }
    updateArenaContent(bidIncreased);
  } else {
    appState.renderedView = 'COMPLETED';
    renderCompletedView();
  }
}

function renderPlayerPhotoImg(player, className = 'player-photo-img') {
  const fallback = buildCricketerSvgDataUri(player);
  const cached = getCachedPlayerPhotoUrl(player);
  return `<img class="${className}" data-player-photo="${escapeHtml(
    player.id
  )}" data-fallback="${escapeHtml(fallback)}" src="${escapeHtml(
    cached || fallback
  )}" alt="${escapeHtml(player.name)}" />`;
}

function startLocalOfflineRoom({
  ownerName,
  franchiseId,
  purseCr = 100,
  aiCount = 0,
  extraHumans = 0,
}) {
  localRoomManager.shutdown();
  appState.transportMode = 'LOCAL';
  const room = localRoomManager.createRoom({
    hostClientId: appState.clientId,
    ownerName: ownerName || 'Manager 1',
    franchiseId: franchiseId || 'RCB',
    settings: { purseCr, bidTimerSec: 12 },
    localMode: true,
  });

  localRoomManager.attachSocket(localVirtualWs, room.code, appState.clientId);
  for (let i = 0; i < extraHumans; i++) {
    localRoomManager.handleMessage(localVirtualWs, {
      type: 'ADD_HUMAN_SEAT',
      ownerName: `Friend ${i + 2}`,
    });
  }
  for (let i = 0; i < aiCount; i++) {
    localRoomManager.handleMessage(localVirtualWs, { type: 'ADD_AI_BOT' });
  }
  const snap = localRoomManager.getRoomSnapshot(room, appState.clientId);
  appState.activeSeatTeamId = snap.myTeamId;
  onRoomStateUpdate(snap);
}

/* ==================== HOME VIEW (2 ADAPTIVE CARDS) ==================== */
function renderHomeView() {
  const urlCode = new URLSearchParams(location.search).get('room') || '';
  if (urlCode && !appState.draftJoinCode) {
    appState.draftJoinCode = urlCode.toUpperCase();
  }
  const franchises = appState.meta.franchises || [];
  const isOnline = isEffectiveOnline();
  const statusLabel =
    appState.connectionState === 'ONLINE'
      ? '🟢 ONLINE CONNECTED'
      : appState.connectionState === 'CHECKING'
      ? '🟡 CONNECTING TO ARENA...'
      : '⚡ OFFLINE MODE (AUTO)';
  const statusPillClass =
    appState.connectionState === 'ONLINE'
      ? 'pill-green'
      : appState.connectionState === 'CHECKING'
      ? 'pill-amber'
      : 'pill-red';

  appRoot.innerHTML = `
    <section class="hero-banner">
      <span class="glass-pill ${statusPillClass}" id="homeStatusPill">${statusLabel} • ${
    appState.meta.totalPlayers || 254
  } REAL IPL PLAYERS</span>
      <h1>The IPL Mega Auction<br />Reimagined in Liquid Glass</h1>
      <p>
        ${
          isOnline
            ? 'Connected to the live online server — host or join a multi-phone auction room with friends (auto-switches offline if connection drops).'
            : 'No online server connected — automatically switched to Offline Mode for Solo vs AI or Pass &amp; Play (auto-switches online when connected).'
        }
      </p>
    </section>

    <section class="home-grid">
      <div class="glass-surface glass-card liquid-sheen">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:14px;">
          <h2 style="margin:0;">${isOnline ? 'Create Online Room' : 'Create Offline Room'}</h2>
          <span class="glass-pill ${isOnline ? 'pill-green' : 'pill-red'}">${
    isOnline ? 'Online Host' : 'Auto-Offline • AI / Solo'
  }</span>
        </div>
        <form id="createRoomForm" class="form-stack">
          <div>
            <label class="field-label" for="createOwnerInput">Your Name</label>
            <input id="createOwnerInput" class="glass-input" required maxlength="22"
              value="${escapeHtml(appState.draftCreateOwner)}" placeholder="e.g. Aarav" />
          </div>
          <div>
            <label class="field-label">Pick Your IPL Franchise</label>
            <div class="franchise-grid" id="createFranchiseGrid">
              ${franchises
                .map(
                  (f) => `
                <button type="button" class="franchise-chip ${
                  appState.selectedCreateFranchise === f.id ? 'selected' : ''
                }" data-fid="${escapeHtml(f.id)}">
                  <img class="team-logo-img" src="${getTeamLogoUrl(f.id)}" alt="${escapeHtml(f.short)}" />
                  <span>${escapeHtml(f.short)}</span>
                </button>`
                )
                .join('')}
            </div>
          </div>
          <div class="settings-row">
            <div>
              <label class="field-label" for="createPurseSelect">Starting Purse</label>
              <select id="createPurseSelect" class="glass-input">
                <option value="100" ${appState.draftCreatePurse === '100' ? 'selected' : ''}>₹100 Cr (Standard)</option>
                <option value="120" ${appState.draftCreatePurse === '120' ? 'selected' : ''}>₹120 Cr (Mega)</option>
                <option value="80" ${appState.draftCreatePurse === '80' ? 'selected' : ''}>₹80 Cr (Tight)</option>
              </select>
            </div>
            ${
              isOnline
                ? `
              <div>
                <label class="field-label" for="createTimerSelect">Bid Clock</label>
                <select id="createTimerSelect" class="glass-input">
                  <option value="12" ${appState.draftCreateTimer === '12' ? 'selected' : ''}>12s per player</option>
                  <option value="8" ${appState.draftCreateTimer === '8' ? 'selected' : ''}>8s (Blitz)</option>
                  <option value="15" ${appState.draftCreateTimer === '15' ? 'selected' : ''}>15s (Relaxed)</option>
                  <option value="20" ${appState.draftCreateTimer === '20' ? 'selected' : ''}>20s (Deep Think)</option>
                </select>
              </div>`
                : `
              <div>
                <label class="field-label" for="createAiSelect">AI Franchises</label>
                <select id="createAiSelect" class="glass-input">
                  <option value="0" ${appState.draftCreateAi === '0' ? 'selected' : ''}>0 (Solo / Custom)</option>
                  <option value="3" ${appState.draftCreateAi === '3' ? 'selected' : ''}>3 AI Teams</option>
                  <option value="5" ${appState.draftCreateAi === '5' ? 'selected' : ''}>5 AI Teams</option>
                  <option value="7" ${appState.draftCreateAi === '7' ? 'selected' : ''}>7 AI Teams</option>
                  <option value="9" ${appState.draftCreateAi === '9' ? 'selected' : ''}>9 AI Teams (Full 10)</option>
                </select>
              </div>`
            }
          </div>
          <button type="submit" class="glass-btn btn-primary" style="margin-top:4px;">
            ${isOnline ? '🔨 Launch Online Room' : '⚡ Start Offline Auction'}
          </button>
        </form>
      </div>

      <div class="glass-surface glass-card liquid-sheen">
        ${
          isOnline
            ? `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:14px;">
            <h2 style="margin:0;">Join Friends' Room</h2>
            <span class="glass-pill pill-green">Online Player</span>
          </div>
          <form id="joinRoomForm" class="form-stack">
            <div>
              <label class="field-label" for="joinCodeInput">Room Code</label>
              <input id="joinCodeInput" class="glass-input" required maxlength="8"
                value="${escapeHtml(appState.draftJoinCode)}"
                placeholder="Enter 5-letter code (e.g. X7K9P)"
                style="text-transform:uppercase;letter-spacing:0.16em;font-weight:700;" />
            </div>
            <div>
              <label class="field-label" for="joinOwnerInput">Your Name</label>
              <input id="joinOwnerInput" class="glass-input" required maxlength="22"
                value="${escapeHtml(appState.draftJoinOwner)}" placeholder="e.g. Riya" />
            </div>
            <div>
              <label class="field-label">Preferred Franchise (Optional)</label>
              <div class="franchise-grid" id="joinFranchiseGrid">
                ${franchises
                  .map(
                    (f) => `
                  <button type="button" class="franchise-chip ${
                    appState.selectedJoinFranchise === f.id ? 'selected' : ''
                  }" data-fid="${escapeHtml(f.id)}">
                    <img class="team-logo-img" src="${getTeamLogoUrl(f.id)}" alt="${escapeHtml(f.short)}" />
                    <span>${escapeHtml(f.short)}</span>
                  </button>`
                  )
                  .join('')}
              </div>
            </div>
            <button type="submit" class="glass-btn btn-primary" style="margin-top:4px;">
              ⚡ Enter Online Room
            </button>
          </form>`
            : `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:14px;">
            <h2 style="margin:0;">Pass &amp; Play (1 Phone)</h2>
            <span class="glass-pill">Offline Friends</span>
          </div>
          <form id="passPlayForm" class="form-stack">
            <div class="muted" style="font-size:0.84rem;line-height:1.45;">
              Bid turn-by-turn with friends on this device. When an online link is reachable, this card automatically switches back to Join Online Room.
            </div>
            <div class="settings-row">
              <div>
                <label class="field-label" for="joinOwnerInput">Host Name</label>
                <input id="joinOwnerInput" class="glass-input" required maxlength="22"
                  value="${escapeHtml(appState.draftJoinOwner || 'Friend 1')}" placeholder="e.g. Aarav" />
              </div>
              <div>
                <label class="field-label" for="passFriendsCountSelect">Local Friends</label>
                <select id="passFriendsCountSelect" class="glass-input">
                  <option value="2" ${appState.draftPassFriends === '2' ? 'selected' : ''}>2 Friends</option>
                  <option value="3" ${appState.draftPassFriends === '3' ? 'selected' : ''}>3 Friends</option>
                  <option value="4" ${appState.draftPassFriends === '4' ? 'selected' : ''}>4 Friends</option>
                  <option value="5" ${appState.draftPassFriends === '5' ? 'selected' : ''}>5 Friends</option>
                  <option value="6" ${appState.draftPassFriends === '6' ? 'selected' : ''}>6 Friends</option>
                </select>
              </div>
            </div>
            <div>
              <label class="field-label">Host Franchise</label>
              <div class="franchise-grid" id="joinFranchiseGrid">
                ${franchises
                  .map(
                    (f) => `
                  <button type="button" class="franchise-chip ${
                    (appState.selectedJoinFranchise || 'CSK') === f.id ? 'selected' : ''
                  }" data-fid="${escapeHtml(f.id)}">
                    <img class="team-logo-img" src="${getTeamLogoUrl(f.id)}" alt="${escapeHtml(f.short)}" />
                    <span>${escapeHtml(f.short)}</span>
                  </button>`
                  )
                  .join('')}
              </div>
            </div>
            <button type="submit" class="glass-btn btn-primary" style="margin-top:4px;">
              👥 Start Pass &amp; Play
            </button>
          </form>`
        }
      </div>
    </section>
  `;

  document.getElementById('createFranchiseGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fid]');
    if (!btn) return;
    appState.selectedCreateFranchise = btn.dataset.fid;
    document.querySelectorAll('#createFranchiseGrid .franchise-chip').forEach((el) => {
      el.classList.toggle('selected', el.dataset.fid === appState.selectedCreateFranchise);
    });
  });

  document.getElementById('joinFranchiseGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-fid]');
    if (!btn) return;
    if (isOnline) {
      appState.selectedJoinFranchise =
        appState.selectedJoinFranchise === btn.dataset.fid ? '' : btn.dataset.fid;
    } else {
      appState.selectedJoinFranchise = btn.dataset.fid;
    }
    const activeFid = isOnline ? appState.selectedJoinFranchise : appState.selectedJoinFranchise || 'CSK';
    document.querySelectorAll('#joinFranchiseGrid .franchise-chip').forEach((el) => {
      el.classList.toggle('selected', el.dataset.fid === activeFid);
    });
  });

  document.getElementById('createRoomForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ownerName = document.getElementById('createOwnerInput').value.trim() || 'Manager 1';
    const purseCr = Number(document.getElementById('createPurseSelect').value);
    appState.draftCreateOwner = ownerName;
    appState.draftCreatePurse = String(purseCr);

    if (!isEffectiveOnline()) {
      const aiCount = Number(document.getElementById('createAiSelect')?.value ?? 5);
      appState.draftCreateAi = String(aiCount);
      startLocalOfflineRoom({
        ownerName,
        franchiseId: appState.selectedCreateFranchise,
        purseCr,
        aiCount,
      });
      return;
    }

    const bidTimerSec = Number(document.getElementById('createTimerSelect')?.value || 12);
    appState.draftCreateTimer = String(bidTimerSec);
    try {
      const data = await apiFetch('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          clientId: appState.clientId,
          ownerName,
          franchiseId: appState.selectedCreateFranchise,
          settings: { purseCr, bidTimerSec },
        }),
      });
      setConnectionState('ONLINE', { silent: true });
      connectWebSocket(data.code);
      onRoomStateUpdate(data.state);
    } catch (err) {
      setConnectionState('OFFLINE', { silent: true });
      showToast(`Online server unreachable (${err.message}) — started Offline Mode!`);
      startLocalOfflineRoom({
        ownerName,
        franchiseId: appState.selectedCreateFranchise,
        purseCr,
        aiCount: Number(appState.draftCreateAi || 5),
      });
    }
  });

  document.getElementById('joinRoomForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = document.getElementById('joinCodeInput').value.trim().toUpperCase();
    const ownerName = document.getElementById('joinOwnerInput').value.trim();
    appState.draftJoinCode = code;
    appState.draftJoinOwner = ownerName;
    try {
      const data = await apiFetch('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({
          code,
          clientId: appState.clientId,
          ownerName,
          franchiseId: appState.selectedJoinFranchise || undefined,
        }),
      });
      setConnectionState('ONLINE', { silent: true });
      connectWebSocket(data.code);
      onRoomStateUpdate(data.state);
    } catch (err) {
      if (err.name === 'AbortError' || /fetch|network|link/i.test(err.message)) {
        setConnectionState('OFFLINE');
      } else {
        showToast(err.message);
      }
    }
  });

  document.getElementById('passPlayForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const ownerName = document.getElementById('joinOwnerInput').value.trim() || 'Friend 1';
    const friendsCount = Math.max(2, Number(document.getElementById('passFriendsCountSelect').value || 2));
    appState.draftJoinOwner = ownerName;
    appState.draftPassFriends = String(friendsCount);
    startLocalOfflineRoom({
      ownerName,
      franchiseId: appState.selectedJoinFranchise || 'CSK',
      purseCr: 100,
      extraHumans: friendsCount - 1,
    });
  });
}

/* ==================== LOBBY VIEW ==================== */
function renderLobbyView(preserveFocus) {
  const r = appState.room;
  const myTeam = r.teams.find((t) => t.id === r.myTeamId);
  const takenIds = new Set(
    r.teams.filter((t) => t.id !== r.myTeamId).map((t) => t.franchise.id)
  );
  const lanBase =
    location.hostname === 'localhost' && appState.meta.lanUrls?.length
      ? appState.meta.lanUrls[0]
      : getServerBase() || location.origin;
  const inviteUrl = `${lanBase}/?room=${r.code}`;
  const activeId = preserveFocus ? document.activeElement?.id : null;

  appRoot.innerHTML = `
    <div class="glass-surface glass-card room-hero-bar liquid-sheen">
      ${
        r.localMode
          ? `
        <div>
          <div class="field-label">Offline Mode • Zero Internet Required</div>
          <div class="room-code-big" style="letter-spacing:0.06em;">OFFLINE ARENA</div>
          <div class="muted" style="font-size:0.84rem;margin-top:4px;">
            Solo vs AI Franchises or add Pass &amp; Play friends on this device
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;">
          <button class="glass-btn btn-primary" id="startAuctionBtn" type="button">🔨 Start IPL Auction</button>
        </div>`
          : `
        <div>
          <div class="field-label">Share Room Code With Friends</div>
          <div class="room-code-big">${escapeHtml(r.code)}</div>
          <div class="muted" style="font-size:0.84rem;margin-top:4px;">
            Friends on Wi-Fi/Internet can open: <code>${escapeHtml(inviteUrl)}</code>
          </div>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:10px;">
          <button class="glass-btn" id="copyInviteBtn" type="button">📋 Copy Invite Link</button>
          ${
            r.isHost
              ? `<button class="glass-btn btn-primary" id="startAuctionBtn" type="button">🔨 Start IPL Auction</button>`
              : `<span class="glass-pill pill-amber">Waiting for Host to start...</span>`
          }
        </div>`
      }
    </div>

    <div class="lobby-grid">
      <div class="glass-surface glass-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:14px;">
          <h3 style="margin:0;">Franchises (${r.teams.length}/10)</h3>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${
              r.localMode && r.isHost
                ? `<button class="glass-btn btn-sm" id="addSeatBtn" type="button" ${
                    r.teams.length >= 10 ? 'disabled' : ''
                  }>👥 + Pass &amp; Play Friend</button>`
                : ''
            }
            ${
              r.isHost
                ? `<button class="glass-btn btn-sm" id="addBotBtn" type="button" ${
                    r.teams.length >= 10 ? 'disabled' : ''
                  }>🤖 + Add AI Franchise</button>`
                : ''
            }
          </div>
        </div>
        <div class="lobby-teams-list">
          ${r.teams
            .map(
              (t) => `
            <div class="lobby-team-card ${t.id === r.myTeamId ? 'is-mine' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <span class="team-badge" style="border-color:${escapeHtml(t.franchise.accent)}">
                  <img class="team-logo-sm" src="${getTeamLogoUrl(t.franchise.id)}" alt="${escapeHtml(
                t.franchise.short
              )}" />
                  ${escapeHtml(t.franchise.short)}
                </span>
                ${
                  t.isBot || (r.localMode && t.id !== r.myTeamId)
                    ? r.isHost
                      ? `<button class="glass-btn btn-xs" data-remove-bot="${escapeHtml(t.id)}" type="button">Remove</button>`
                      : `<span class="glass-pill">${t.isBot ? 'AI Bot' : 'Local'}</span>`
                    : `<span class="glass-pill ${t.connected ? 'pill-green' : 'pill-amber'}">${
                        r.localMode ? 'Host' : t.connected ? 'Online' : 'Reconnecting'
                      }</span>`
                }
              </div>
              <div style="font-weight:700;">${escapeHtml(t.name)}</div>
              <div class="muted" style="font-size:0.84rem;">Owner: ${escapeHtml(t.ownerName)}</div>
            </div>`
            )
            .join('')}
        </div>

        ${
          myTeam
            ? `
          <div style="margin-top:18px;padding-top:16px;border-top:1px solid rgba(255,120,132,0.16);">
            <div class="field-label">Switch Your Franchise</div>
            <div class="franchise-grid" id="lobbySwitchFranchise">
              ${appState.meta.franchises
                .map(
                  (f) => `
                <button type="button" class="franchise-chip ${
                  myTeam.franchise.id === f.id ? 'selected' : ''
                }" data-switch-fid="${escapeHtml(f.id)}" ${takenIds.has(f.id) ? 'disabled' : ''}>
                  <img class="team-logo-img" src="${getTeamLogoUrl(f.id)}" alt="${escapeHtml(f.short)}" />
                  <span>${escapeHtml(f.short)}</span>
                </button>`
                )
                .join('')}
            </div>
          </div>`
            : ''
        }
      </div>

      <div class="glass-surface glass-card">
        <h3>Auction Rules, RTM & Sets</h3>
        <div class="form-stack">
          <div class="settings-row">
            <div>
              <label class="field-label">Purse Limit</label>
              <select id="lobbyPurse" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                ${[80, 100, 120]
                  .map(
                    (v) =>
                      `<option value="${v}" ${r.settings.purseCr === v ? 'selected' : ''}>₹${v} Cr</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="field-label">Bid Timer</label>
              <select id="lobbyTimer" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                ${[8, 12, 15, 20]
                  .map(
                    (v) =>
                      `<option value="${v}" ${r.settings.bidTimerSec === v ? 'selected' : ''}>${v}s</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <label class="field-label">Max Squad Size</label>
              <select id="lobbyMaxSquad" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                ${[15, 18, 22, 25]
                  .map(
                    (v) =>
                      `<option value="${v}" ${r.settings.maxSquad === v ? 'selected' : ''}>${v} Players</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="field-label">Max Overseas</label>
              <select id="lobbyMaxOverseas" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                ${[4, 6, 8]
                  .map(
                    (v) =>
                      `<option value="${v}" ${r.settings.maxOverseas === v ? 'selected' : ''}>${v} Overseas</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <label class="field-label">RTM Cards per Franchise</label>
              <select id="lobbyRtmCards" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                ${[0, 1, 2, 3]
                  .map(
                    (v) =>
                      `<option value="${v}" ${r.settings.rtmCards === v ? 'selected' : ''}>${
                        v === 0 ? 'Disabled (0 RTM)' : `${v} RTM Card${v > 1 ? 's' : ''}`
                      }</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label class="field-label">Players Pool Size</label>
              <select id="lobbyScaleMode" class="glass-input" ${!r.isHost ? 'disabled' : ''}>
                <option value="scaled" ${r.settings.scaleToTeams ? 'selected' : ''}>
                  Scaled to ${r.teams.length} Teams (~${r.previewPoolCount} Players)
                </option>
                <option value="full" ${!r.settings.scaleToTeams ? 'selected' : ''}>
                  Full Mega Pool (Up to ${appState.meta.totalPlayers} Players)
                </option>
              </select>
            </div>
          </div>

          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <label class="field-label" style="margin:0;">Auction Conductor Set Order (Who Bids First)</label>
              ${
                r.isHost
                  ? `<div style="display:flex;gap:6px;">
                      <button type="button" class="react-chip" id="presetBatFirstBtn">Batters → Pacers → Spinners</button>
                      <button type="button" class="react-chip" id="presetMarqueeFirstBtn">Marquee First</button>
                    </div>`
                  : ''
              }
            </div>
            <div class="set-order-list" id="lobbySetOrderList">
              ${[
                ...r.settings.sets.map((sid) => appState.meta.sets.find((m) => m.id === sid)).filter(Boolean),
                ...appState.meta.sets.filter((m) => !r.settings.sets.includes(m.id)),
              ]
                .map((s) => {
                  const activeIdx = r.settings.sets.indexOf(s.id);
                  const active = activeIdx !== -1;
                  return `
                    <div class="set-order-row ${active ? '' : 'inactive'}">
                      <div style="display:flex;align-items:center;gap:8px;">
                        <button type="button" class="set-toggle ${active ? 'active' : ''}" data-set="${escapeHtml(
                    s.id
                  )}" ${!r.isHost ? 'disabled' : ''}>${
                    active ? `${activeIdx + 1}. ` : ''
                  }${escapeHtml(s.label)}</button>
                      </div>
                      ${
                        r.isHost && active
                          ? `<div style="display:flex;gap:4px;">
                              <button type="button" class="glass-btn btn-xs" data-move-set="${escapeHtml(
                                s.id
                              )}" data-dir="-1" ${activeIdx === 0 ? 'disabled' : ''}>▲</button>
                              <button type="button" class="glass-btn btn-xs" data-move-set="${escapeHtml(
                                s.id
                              )}" data-dir="1" ${
                              activeIdx === r.settings.sets.length - 1 ? 'disabled' : ''
                            }>▼</button>
                            </div>`
                          : ''
                      }
                    </div>`;
                })
                .join('')}
            </div>
          </div>

          <div class="glass-pill" style="justify-content:center;margin-top:4px;">
            🎙️ Female Auctioneer Voice speaks live calls (25L / 50L / 75L / 1Cr slabs) • Pool: ${
              r.previewPoolCount
            } players
          </div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('copyInviteBtn')?.addEventListener('click', async () => {
    try {
      await copyTextSafe(inviteUrl);
      showToast('Invite link copied! Share with your friends.');
    } catch {
      showToast(`Room code: ${r.code}`);
    }
  });

  if (r.isHost) {
    document.getElementById('addSeatBtn')?.addEventListener('click', () => {
      const friendName = prompt('Enter Pass & Play friend name:', `Friend ${r.teams.filter((t) => !t.isBot).length + 1}`);
      if (friendName !== null) {
        sendWS('ADD_HUMAN_SEAT', { ownerName: friendName.trim() || undefined });
      }
    });
    document.getElementById('addBotBtn').addEventListener('click', () => sendWS('ADD_AI_BOT'));
    document.getElementById('startAuctionBtn').addEventListener('click', () =>
      sendWS('START_AUCTION')
    );

    const pushSettings = (overrideSets = null) => {
      const sets = overrideSets || r.settings.sets;
      sendWS('UPDATE_SETTINGS', {
        settings: {
          purseCr: Number(document.getElementById('lobbyPurse').value),
          bidTimerSec: Number(document.getElementById('lobbyTimer').value),
          maxSquad: Number(document.getElementById('lobbyMaxSquad').value),
          maxOverseas: Number(document.getElementById('lobbyMaxOverseas').value),
          rtmCards: Number(document.getElementById('lobbyRtmCards').value),
          scaleToTeams: document.getElementById('lobbyScaleMode').value === 'scaled',
          sets,
        },
      });
    };

    ['lobbyPurse', 'lobbyTimer', 'lobbyMaxSquad', 'lobbyMaxOverseas', 'lobbyRtmCards', 'lobbyScaleMode'].forEach(
      (id) => {
        document.getElementById(id).addEventListener('change', () => pushSettings());
      }
    );

    document.getElementById('presetBatFirstBtn')?.addEventListener('click', () => {
      pushSettings([
        'BATTERS',
        'FAST_BOWLERS',
        'SPINNERS',
        'WICKETKEEPERS',
        'ALL_ROUNDERS',
        'MARQUEE',
        'UNCAPPED_BATTERS',
        'UNCAPPED_PACERS',
        'UNCAPPED_SPINNERS',
        'UNCAPPED_WICKETKEEPERS',
        'UNCAPPED_ALL_ROUNDERS',
      ]);
    });

    document.getElementById('presetMarqueeFirstBtn')?.addEventListener('click', () => {
      pushSettings(appState.meta.sets.map((s) => s.id));
    });

    document.getElementById('lobbySetOrderList').addEventListener('click', (e) => {
      const moveBtn = e.target.closest('[data-move-set]');
      if (moveBtn) {
        const sid = moveBtn.dataset.moveSet;
        const dir = Number(moveBtn.dataset.dir);
        const arr = [...r.settings.sets];
        const idx = arr.indexOf(sid);
        const targetIdx = idx + dir;
        if (idx !== -1 && targetIdx >= 0 && targetIdx < arr.length) {
          [arr[idx], arr[targetIdx]] = [arr[targetIdx], arr[idx]];
          pushSettings(arr);
        }
        return;
      }

      const toggleBtn = e.target.closest('[data-set]');
      if (!toggleBtn) return;
      const arr = [...r.settings.sets];
      const idx = arr.indexOf(toggleBtn.dataset.set);
      if (idx !== -1) {
        if (arr.length <= 1) {
          showToast('Keep at least 1 player set enabled');
          return;
        }
        arr.splice(idx, 1);
      } else {
        arr.push(toggleBtn.dataset.set);
      }
      pushSettings(arr);
    });

    document.querySelectorAll('[data-remove-bot]').forEach((btn) => {
      btn.addEventListener('click', () =>
        sendWS('REMOVE_BOT', { teamId: btn.dataset.removeBot })
      );
    });
  }

  const switchGrid = document.getElementById('lobbySwitchFranchise');
  if (switchGrid) {
    switchGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-switch-fid]');
      if (!btn || btn.disabled) return;
      sendWS('UPDATE_TEAM', { franchiseId: btn.dataset.switchFid });
    });
  }

  if (activeId) {
    document.getElementById(activeId)?.focus();
  }
}

/* ==================== LIVE AUCTION ARENA ==================== */
function renderArenaShell() {
  const r = appState.room;
  appRoot.innerHTML = `
    <div class="glass-surface arena-topbar">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <span class="glass-pill pill-red" id="arenaSetPill">MARQUEE</span>
        <span class="glass-pill" id="arenaProgressPill">Player 1 / 254</span>
        <span class="glass-pill" id="arenaUnsoldPill">Unsold: 0</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        ${
          r.isHost
            ? `
          <button class="glass-btn btn-sm" id="hostPauseBtn" type="button">⏸ Pause</button>
          <button class="glass-btn btn-sm" id="hostSkipBtn" type="button">⏭ Hammer Now</button>
          <button class="glass-btn btn-sm" id="hostEndBtn" type="button">🏁 End Auction</button>`
            : `<span class="glass-pill">Shortcuts: [B / Space] Raise Paddle • [P] Pass</span>`
        }
      </div>
    </div>

    <div class="set-strip" id="arenaSetStrip"></div>

    <div class="arena-grid">
      <aside class="glass-surface rail-card">
        <div class="rail-title">
          <span>Franchises</span>
          <span class="muted" style="font-size:0.72rem;">Click to inspect</span>
        </div>
        <div class="franchise-list" id="arenaTeamsRail"></div>
      </aside>

      <div class="stage-column">
        <section class="glass-surface stage-card liquid-sheen" id="arenaStage">
          <div id="arenaStageContent"></div>
          <div class="floating-reactions-layer" id="floatingReactionsLayer"></div>
        </section>

        <section class="glass-surface up-next-card" id="arenaUpNext"></section>
      </div>

      <aside style="display:flex;flex-direction:column;gap:16px;">
        <div class="glass-surface rail-card" id="arenaMyHud"></div>

        <div class="glass-surface rail-card">
          <div class="rail-title">
            <span>Live Auction Room</span>
            <span class="muted" style="font-size:0.72rem;">Chat & Calls</span>
          </div>
          <div class="chat-feed" id="arenaChatFeed"></div>
          <div class="reactions-bar" id="reactionsBar">
            <button type="button" class="react-chip" data-react="🔥 Bidding War!">🔥 War</button>
            <button type="button" class="react-chip" data-react="🔨 What a Steal!">🔨 Steal</button>
            <button type="button" class="react-chip" data-react="💸 Overpaid!">💸 Overpaid</button>
            <button type="button" class="react-chip" data-react="👑 Marquee Star">👑 Star</button>
          </div>
          <form id="chatForm" style="display:flex;gap:8px;">
            <input id="chatInput" class="glass-input" maxlength="120" placeholder="Talk smack or cheer..." />
            <button class="glass-btn btn-sm btn-primary" type="submit">Send</button>
          </form>
        </div>
      </aside>
    </div>
  `;

  if (r.isHost) {
    document.getElementById('hostPauseBtn').addEventListener('click', () => sendWS('TOGGLE_PAUSE'));
    document.getElementById('hostSkipBtn').addEventListener('click', () => sendWS('SKIP_PLAYER'));
    document.getElementById('hostEndBtn').addEventListener('click', () => {
      if (confirm('End the auction now and calculate final standings?')) {
        sendWS('END_AUCTION');
      }
    });
  }

  document.getElementById('arenaTeamsRail').addEventListener('click', (e) => {
    const row = e.target.closest('[data-inspect-team]');
    if (row) openSquadModal(row.dataset.inspectTeam);
  });

  document.getElementById('reactionsBar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-react]');
    if (btn) sendWS('CHAT', { text: btn.dataset.react, isReaction: true });
  });

  document.getElementById('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('chatInput');
    const txt = input.value.trim();
    if (!txt) return;
    sendWS('CHAT', { text: txt, isReaction: false });
    input.value = '';
  });

  startSmoothTimerLoop();
}

function updateArenaContent(bidIncreased = false) {
  const r = appState.room;
  const p = r.currentPlayer;
  const isNewPlayer = p && p.id !== appState.lastPlayerId;
  if (p) appState.lastPlayerId = p.id;

  const setMeta = appState.meta.sets.find((s) => s.id === p?.set);
  const setPill = document.getElementById('arenaSetPill');
  const progPill = document.getElementById('arenaProgressPill');
  const unsoldPill = document.getElementById('arenaUnsoldPill');
  if (setPill) setPill.textContent = setMeta ? `${setMeta.code} • ${setMeta.label}` : 'AUCTION';
  if (progPill) {
    progPill.textContent = `Player ${Math.min(r.queueIndex + 1, r.queueTotal)} / ${r.queueTotal}`;
  }
  if (unsoldPill) unsoldPill.textContent = `Unsold: ${r.unsoldCount}`;

  const pauseBtn = document.getElementById('hostPauseBtn');
  if (pauseBtn) {
    pauseBtn.textContent = r.roundState === 'PAUSED' ? '▶ Resume' : '⏸ Pause';
  }

  // Set-by-Set Progression Strip
  const setStrip = document.getElementById('arenaSetStrip');
  if (setStrip && Array.isArray(r.setBreakdown)) {
    const activeIdx = r.setBreakdown.findIndex((s) => s.active);
    setStrip.innerHTML = r.setBreakdown
      .map((s, idx) => {
        const cls = s.active ? 'active' : activeIdx > idx ? 'done' : '';
        const icon = s.active ? '🎙️' : activeIdx > idx ? '✓' : '•';
        return `<span class="set-step-pill ${cls}">${icon} ${escapeHtml(s.code)}: ${escapeHtml(
          s.label
        )} (${s.total})</span>`;
      })
      .join('');
  }

  // Left Rail: Franchises with Team Logos & RTM Cards (only re-render when teams/bids change)
  const rail = document.getElementById('arenaTeamsRail');
  const teamsSig = JSON.stringify([
    r.currentBidderId,
    r.teams.map((t) => [t.id, t.purseRemaining, t.squad.length, t.overseasCount, t.rtmRemaining, t.passed, t.connected]),
  ]);
  if (rail && teamsSig !== appState.lastTeamsSig) {
    appState.lastTeamsSig = teamsSig;
    rail.innerHTML = r.teams
      .map((t) => {
        const isLeading = r.currentBidderId === t.id;
        const isMine = t.id === r.myTeamId;
        const pct = Math.max(0, Math.min(100, (t.purseRemaining / r.settings.purseCr) * 100));
        return `
          <div class="franchise-row ${isLeading ? 'leading' : ''} ${isMine ? 'is-mine' : ''}"
               data-inspect-team="${escapeHtml(t.id)}">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
              <div style="display:flex;align-items:center;gap:7px;">
                <img class="team-logo-img" src="${getTeamLogoUrl(t.franchise.id)}" alt="${escapeHtml(
          t.franchise.short
        )}" />
                <strong>${escapeHtml(t.franchise.short)}</strong>
                ${t.isBot ? '<span class="muted" style="font-size:0.7rem;">AI</span>' : ''}
                ${
                  isMine
                    ? '<span class="glass-pill pill-red" style="padding:2px 7px;font-size:0.65rem;">YOU</span>'
                    : ''
                }
              </div>
              <span class="tabular" style="font-weight:700;">${formatCr(t.purseRemaining)}</span>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-top:5px;font-size:0.74rem;" class="muted">
              <span>${escapeHtml(t.ownerName)}</span>
              <span>${t.squad.length}/${r.settings.maxSquad} • ✈️ ${t.overseasCount}/${
          r.settings.maxOverseas
        }${r.settings.rtmCards > 0 ? ` • 🪪 ${t.rtmRemaining}` : ''}</span>
            </div>
            ${
              isLeading
                ? `<div style="margin-top:5px;font-size:0.74rem;color:#ffd5d9;font-weight:700;">🔨 HIGHEST BIDDER</div>`
                : t.passed
                ? `<div style="margin-top:5px;font-size:0.72rem;color:var(--text-dim);">Passed this round</div>`
                : ''
            }
            <div class="purse-bar-track">
              <div class="purse-bar-fill" style="width:${pct}%"></div>
            </div>
          </div>`;
      })
      .join('');
  }

  // Center Stage Content (avoid mid-tap DOM rebuild when only chat arrives)
  const stageContent = document.getElementById('arenaStageContent');
  const actingTeamId = getActingTeamId();
  const localHumanTeams = r.teams.filter((t) => !t.isBot);
  const stageSig = JSON.stringify([
    r.roundNumber,
    r.queueIndex,
    p?.id,
    r.roundState,
    r.currentBid,
    r.currentBidderId,
    r.nextMinBid,
    actingTeamId,
    localHumanTeams.length,
    r.rtmContext?.price,
    r.rtmContext?.rtmTeamId,
    r.rtmContext?.winnerTeamId,
    r.lastHammerResult?.player?.id,
    r.lastHammerResult?.sold,
  ]);

  if (stageContent && p && stageSig !== appState.lastStageSig) {
    appState.lastStageSig = stageSig;
    appState.lastTimerRenderKey = null;
    const myTeam = r.teams.find((t) => t.id === actingTeamId) || r.teams.find((t) => t.id === r.myTeamId);
    const leadingTeam = r.teams.find((t) => t.id === r.currentBidderId);
    const nextMin = r.nextMinBid;
    const maxSafe = computeMaxSafeBid(myTeam, r.settings);

    let disableReason = '';
    if (r.roundState === 'PAUSED') disableReason = 'Auction is paused by host';
    else if (r.roundState !== 'BIDDING') disableReason = 'Resolving hammer / RTM...';
    else if (!myTeam) disableReason = 'Spectator mode';
    else if (r.currentBidderId === myTeam.id) disableReason = `${myTeam.franchise.short} currently holds the highest bid!`;
    else if (myTeam.squad.length >= r.settings.maxSquad) disableReason = 'Your squad is full';
    else if (p.overseas && myTeam.overseasCount >= r.settings.maxOverseas) {
      disableReason = `Overseas quota full (${r.settings.maxOverseas}/${r.settings.maxOverseas})`;
    } else if (nextMin > maxSafe) {
      disableReason = `Max safe bid is ${formatCr(maxSafe)} (purse reserve for min XI)`;
    }

    const statsEntries = Object.entries(p.stats || {}).slice(0, 4);
    const baseRef = r.currentBid === null ? p.basePrice : r.currentBid;
    const bidOptions = [
      { step: 0.25, label: '+25 Lakhs' },
      { step: 0.5, label: '+50 Lakhs' },
      { step: 0.75, label: '+75 Lakhs' },
      { step: 1.0, label: '+1 Cr' },
    ].map((opt) => {
      const total = roundCr(baseRef + opt.step);
      const valid =
        !disableReason && total >= nextMin && total <= maxSafe;
      return { ...opt, total, valid };
    });

    const incAmount =
      r.currentBid === null ? p.basePrice : roundCr(nextMin - r.currentBid);
    const incLabel =
      r.currentBid === null
        ? 'OPENING BASE'
        : `+${formatCr(incAmount)} MIN`;

    stageContent.innerHTML = `
      <div class="${isNewPlayer ? 'spotlight-enter' : ''}">
        <div class="stage-header">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="glass-pill pill-red">${escapeHtml(ROLE_LABELS[p.role] || p.role)}</span>
            <span class="glass-pill">${FLAG_MAP[p.country] || '🌍'} ${escapeHtml(p.country)} ${
      p.overseas ? '• OVERSEAS' : '• DOMESTIC'
    }</span>
            <span class="glass-pill">${escapeHtml(p.style)}</span>
            ${
              p.lastTeam
                ? `<span class="glass-pill">
                    <img class="team-logo-sm" src="${getTeamLogoUrl(p.lastTeam)}" alt="${escapeHtml(
                    p.lastTeam
                  )}" />
                    Prev: ${escapeHtml(p.lastTeam)}
                  </span>`
                : ''
            }
          </div>
          <span class="glass-pill pill-amber">Base: ${formatCr(p.basePrice)}</span>
        </div>

        <div class="player-spotlight">
          <div class="player-photo-frame">
            ${renderPlayerPhotoImg(p)}
            ${
              p.lastTeam
                ? `<div class="player-last-team-badge" title="Previous Franchise: ${escapeHtml(
                    p.lastTeam
                  )}">
                    <img class="team-logo-sm" src="${getTeamLogoUrl(p.lastTeam)}" alt="${escapeHtml(
                    p.lastTeam
                  )}" />
                  </div>`
                : ''
            }
            <div class="player-rating-badge">OVR ${p.rating}</div>
          </div>
          <div>
            <div class="player-name">${escapeHtml(p.name)}</div>
            <div class="muted" style="font-size:0.95rem;">${escapeHtml(p.specialty)}</div>
            <div class="stats-strip">
              ${statsEntries
                .map(
                  ([k, v]) => `
                <div class="stat-box">
                  <div class="stat-val tabular">${escapeHtml(v)}</div>
                  <div class="stat-lbl">${escapeHtml(k)}</div>
                </div>`
                )
                .join('')}
            </div>
          </div>
        </div>
      </div>

      <div class="bid-center" id="bidCenterBox">
        <div class="timer-ring-wrap">
          <svg class="timer-svg" viewBox="0 0 120 120">
            <defs>
              <linearGradient id="redLiquidGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#ffa3ac" />
                <stop offset="100%" stop-color="#ff384c" />
              </linearGradient>
            </defs>
            <circle class="timer-track" cx="60" cy="60" r="50" />
            <circle class="timer-progress" id="timerCircle" cx="60" cy="60" r="50"
              stroke-dasharray="314.16" stroke-dashoffset="0" />
          </svg>
          <div class="timer-text">
            <div class="timer-sec tabular" id="timerSecondsText">${r.settings.bidTimerSec}s</div>
            <div class="muted" style="font-size:0.68rem;letter-spacing:0.12em;">CLOCK</div>
          </div>
        </div>

        <div>
          <div class="field-label">${
            r.currentBid === null ? 'Opening Bid' : 'Current Highest Bid'
          }</div>
          <div class="current-bid-amount tabular ${bidIncreased ? 'bid-pop' : ''}">
            ${r.currentBid === null ? formatCr(p.basePrice) : formatCr(r.currentBid)}
          </div>
          <div style="margin-top:8px;">
            ${
              leadingTeam
                ? `<span class="glass-pill pill-red">
                    <img class="team-logo-sm" src="${getTeamLogoUrl(
                      leadingTeam.franchise.id
                    )}" alt="${escapeHtml(leadingTeam.franchise.short)}" />
                    ${escapeHtml(leadingTeam.franchise.name)} (${escapeHtml(leadingTeam.ownerName)})
                  </span>`
                : `<span class="glass-pill">No bids placed yet — open the bidding!</span>`
            }
          </div>
        </div>
      </div>

      ${renderRtmBannerHtml(r, myTeam, maxSafe)}

      ${
        r.localMode && localHumanTeams.length > 1
          ? `
        <div class="seat-switcher" id="seatSwitcherBar">
          <span class="field-label" style="margin:0;">Bidding As:</span>
          ${localHumanTeams
            .map(
              (ht) => `
            <button type="button" class="seat-pill ${
              myTeam?.id === ht.id ? 'active' : ''
            }" data-seat-id="${escapeHtml(ht.id)}">
              <img class="team-logo-sm" src="${getTeamLogoUrl(ht.franchise.id)}" alt="${escapeHtml(
                ht.franchise.short
              )}" />
              ${escapeHtml(ht.franchise.short)} (${escapeHtml(ht.ownerName)})
            </button>`
            )
            .join('')}
        </div>`
          : ''
      }

      <div class="bid-options-grid">
        ${bidOptions
          .map(
            (opt, idx) => `
          <button class="glass-btn ${idx === 0 ? 'btn-primary' : ''} bid-option-btn"
                  data-bid-amount="${opt.total}" type="button" ${opt.valid ? '' : 'disabled'}>
            <span class="bid-opt-step">${escapeHtml(opt.label)}</span>
            <span class="bid-opt-total tabular">${formatCr(opt.total)}</span>
          </button>`
          )
          .join('')}
      </div>

      <div class="bid-controls">
        ${
          r.currentBid === null
            ? `<button class="glass-btn btn-primary paddle-btn" id="placeBidBtn" type="button" ${
                disableReason ? 'disabled' : ''
              }>
                <span>🏓 OPEN AT BASE • ${formatCr(nextMin)}</span>
                <span class="paddle-inc-tag">${escapeHtml(incLabel)}</span>
              </button>`
            : `<button class="glass-btn btn-primary paddle-btn" id="placeBidBtn" type="button" ${
                disableReason ? 'disabled' : ''
              }>
                <span>🏓 RAISE PADDLE • ${formatCr(nextMin)}</span>
                <span class="paddle-inc-tag">${escapeHtml(incLabel)}</span>
              </button>`
        }
        <button class="glass-btn" id="passPlayerBtn" type="button" ${
          !myTeam || r.roundState !== 'BIDDING' || r.currentBidderId === myTeam.id ? 'disabled' : ''
        }>
          Drop Out
        </button>
      </div>

      ${
        disableReason
          ? `<div class="muted" style="font-size:0.83rem;margin-top:10px;">ℹ️ ${escapeHtml(
              disableReason
            )}</div>`
          : ''
      }

      <div class="bid-ticker">
        ${(r.bidHistory || [])
          .slice(0, 6)
          .map(
            (b) => `
          <span class="glass-pill" style="font-size:0.74rem;">
            <span class="franchise-dot" style="background:${escapeHtml(b.franchiseAccent)}"></span>
            ${escapeHtml(b.franchiseShort)} ${formatCr(b.amount)}
          </span>`
          )
          .join('')}
      </div>

      ${
        r.roundState === 'HAMMER' && r.lastHammerResult
          ? renderHammerOverlayHtml(r.lastHammerResult)
          : ''
      }
    `;

    hydratePlayerPhotos(stageContent, appState.playersById);

    document.getElementById('seatSwitcherBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-seat-id]');
      if (!btn) return;
      appState.activeSeatTeamId = btn.dataset.seatId;
      updateArenaContent(false);
    });

    document.getElementById('placeBidBtn')?.addEventListener('click', () =>
      sendWS('PLACE_BID', { amount: nextMin })
    );
    stageContent.querySelectorAll('[data-bid-amount]').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendWS('PLACE_BID', { amount: Number(btn.dataset.bidAmount) });
      });
    });
    document.getElementById('passPlayerBtn')?.addEventListener('click', () =>
      sendWS('PASS_PLAYER')
    );

    // Wire RTM buttons if active
    document.getElementById('rtmUseBtn')?.addEventListener('click', () =>
      sendWS('RTM_DECISION', { useRtm: true, teamId: r.rtmContext?.rtmTeamId })
    );
    document.getElementById('rtmDeclineBtn')?.addEventListener('click', () =>
      sendWS('RTM_DECISION', { useRtm: false, teamId: r.rtmContext?.rtmTeamId })
    );
    document.getElementById('rtmCounterSendBtn')?.addEventListener('click', () => {
      sendWS('RTM_COUNTER_BID', { amount: nextMin, teamId: r.rtmContext?.winnerTeamId });
    });
    document.getElementById('rtmCounterPassBtn')?.addEventListener('click', () =>
      sendWS('RTM_COUNTER_PASS', { teamId: r.rtmContext?.winnerTeamId })
    );

    syncTimerRingOnce();
  }

  // Upcoming Next Bidding Players Panel (only rebuild when queue changes)
  const upNextEl = document.getElementById('arenaUpNext');
  const upNextSig = `${r.roundNumber}:${r.queueIndex}:${r.queueRemaining}`;
  if (upNextEl && upNextSig !== appState.lastUpNextSig) {
    appState.lastUpNextSig = upNextSig;
    const upcoming = r.upcomingPlayers || [];
    upNextEl.innerHTML = `
      <div class="rail-title" style="margin-bottom:10px;">
        <span>⏭ Next Players Up For Bidding (${upcoming.length})</span>
        <span class="muted" style="font-size:0.74rem;">${r.queueRemaining} remaining in queue</span>
      </div>
      ${
        upcoming.length === 0
          ? `<div class="muted" style="font-size:0.84rem;">Final player of this round!</div>`
          : `<div class="up-next-strip">
              ${upcoming
                .map(
                  (up, i) => `
                <div class="up-next-item">
                  ${renderPlayerPhotoImg(up, 'player-mini-photo')}
                  <div style="min-width:0;">
                    <div style="font-weight:700;font-size:0.84rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                      ${i + 1}. ${escapeHtml(up.name)}
                    </div>
                    <div class="muted" style="font-size:0.73rem;">
                      ${FLAG_MAP[up.country] || '🌍'} ${escapeHtml(up.role)} • OVR ${up.rating}
                    </div>
                    <div style="font-size:0.73rem;color:var(--red-soft);">Base ${formatCr(
                      up.basePrice
                    )}</div>
                  </div>
                </div>`
                )
                .join('')}
            </div>`
      }
    `;
    hydratePlayerPhotos(upNextEl, appState.playersById);
  }

  // Right Rail: My Franchise HUD
  const myHud = document.getElementById('arenaMyHud');
  const myTeam = r.teams.find((t) => t.id === actingTeamId) || r.teams.find((t) => t.id === r.myTeamId);
  if (myHud && myTeam) {
    const roles = { BAT: 0, BOWL: 0, AR: 0, WK: 0 };
    for (const s of myTeam.squad) {
      if (roles[s.player.role] !== undefined) roles[s.player.role]++;
    }
    const maxSafe = computeMaxSafeBid(myTeam, r.settings);

    myHud.innerHTML = `
      <div class="rail-title">
        <span style="display:flex;align-items:center;gap:6px;">
          <img class="team-logo-sm" src="${getTeamLogoUrl(myTeam.franchise.id)}" alt="${escapeHtml(
      myTeam.franchise.short
    )}" />
          Your Franchise (${escapeHtml(myTeam.franchise.short)})
        </span>
        <button class="glass-btn btn-xs" id="inspectMineBtn" type="button">Squad (${myTeam.squad.length})</button>
      </div>
      <div class="my-hud-grid">
        <div class="stat-box">
          <div class="stat-val tabular">${formatCr(myTeam.purseRemaining)}</div>
          <div class="stat-lbl">Purse Left</div>
        </div>
        <div class="stat-box">
          <div class="stat-val tabular">${formatCr(maxSafe)}</div>
          <div class="stat-lbl">Max Safe Bid</div>
        </div>
      </div>
      <div class="role-pills">
        <div class="role-mini"><strong>${roles.BAT}</strong><div class="muted">BAT</div></div>
        <div class="role-mini"><strong>${roles.WK}</strong><div class="muted">WK</div></div>
        <div class="role-mini"><strong>${roles.AR}</strong><div class="muted">AR</div></div>
        <div class="role-mini"><strong>${roles.BOWL}</strong><div class="muted">BOWL</div></div>
      </div>
      <div class="muted" style="font-size:0.78rem;">
        Overseas: <strong>${myTeam.overseasCount}/${r.settings.maxOverseas}</strong> •
        Min XI: <strong>${Math.min(myTeam.squad.length, r.settings.minSquad)}/${
      r.settings.minSquad
    }</strong>${
      r.settings.rtmCards > 0 ? ` • RTM: <strong>🪪 ${myTeam.rtmRemaining}</strong>` : ''
    }
      </div>
    `;
    document.getElementById('inspectMineBtn')?.addEventListener('click', () =>
      openSquadModal(myTeam.id)
    );
  }

  // Right Rail: Chat Feed
  const chatFeed = document.getElementById('arenaChatFeed');
  if (chatFeed) {
    chatFeed.innerHTML = (r.chat || [])
      .map((c) => {
        const cls = c.kind === 'SOLD' ? 'sold' : c.kind === 'UNSOLD' ? 'unsold' : '';
        return `
          <div class="chat-item ${cls}">
            <strong style="color:${escapeHtml(c.accent || '#ff8a93')}">${escapeHtml(
          c.franchiseShort || c.sender
        )}:</strong>
            <span>${escapeHtml(c.text)}</span>
          </div>`;
      })
      .join('');
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }
}

function renderRtmBannerHtml(r, myTeam, maxSafe) {
  if (
    r.roundState !== 'RTM_OFFER' &&
    r.roundState !== 'RTM_COUNTER' &&
    r.roundState !== 'RTM_FINAL'
  ) {
    return '';
  }
  const ctx = r.rtmContext;
  if (!ctx) return '';
  const rtmTeam = r.teams.find((t) => t.id === ctx.rtmTeamId);
  const winnerTeam = r.teams.find((t) => t.id === ctx.winnerTeamId);
  const isMyRtm = rtmTeam && ((myTeam && myTeam.id === ctx.rtmTeamId) || (r.localMode && !rtmTeam.isBot));
  const isMyCounter = winnerTeam && ((myTeam && myTeam.id === ctx.winnerTeamId) || (r.localMode && !winnerTeam.isBot));

  if (r.roundState === 'RTM_OFFER' || r.roundState === 'RTM_FINAL') {
    const label =
      r.roundState === 'RTM_OFFER'
        ? `${rtmTeam?.franchise.short} can use RTM Card to match ${formatCr(ctx.price)}!`
        : `${winnerTeam?.franchise.short} counter-raised to ${formatCr(ctx.price)}! ${rtmTeam?.franchise.short} to match?`;
    return `
      <div class="rtm-banner">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <div>
            <div class="field-label">🪪 Right To Match (RTM) Active</div>
            <div style="font-weight:700;">${escapeHtml(label)}</div>
          </div>
          ${
            isMyRtm
              ? `<div style="display:flex;gap:8px;">
                  <button class="glass-btn btn-primary btn-sm" id="rtmUseBtn" type="button">🪪 Match ${formatCr(
                    ctx.price
                  )}</button>
                  <button class="glass-btn btn-sm" id="rtmDeclineBtn" type="button">Decline</button>
                </div>`
              : `<span class="glass-pill pill-amber">Waiting on ${escapeHtml(
                  rtmTeam?.franchise.short
                )}...</span>`
          }
        </div>
      </div>`;
  }

  // RTM_COUNTER
  const minCounter = r.nextMinBid;
  const winnerMaxSafe = winnerTeam ? computeMaxSafeBid(winnerTeam, r.settings) : maxSafe;
  return `
    <div class="rtm-banner">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <div>
          <div class="field-label">⚡ Final Counter-Raise Opportunity</div>
          <div style="font-weight:700;">
            ${escapeHtml(rtmTeam?.franchise.short)} triggered RTM! ${escapeHtml(
    winnerTeam?.franchise.short
  )} can make 1 final counter-bid.
          </div>
        </div>
        ${
          isMyCounter
            ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <button class="glass-btn btn-primary btn-sm" id="rtmCounterSendBtn" type="button" ${
                  minCounter > winnerMaxSafe ? 'disabled' : ''
                }>⚡ Counter Raise • ${formatCr(minCounter)}</button>
                <button class="glass-btn btn-sm" id="rtmCounterPassBtn" type="button">Let RTM Take</button>
              </div>`
            : `<span class="glass-pill pill-amber">Waiting on ${escapeHtml(
                winnerTeam?.franchise.short
              )}...</span>`
        }
      </div>
    </div>`;
}

function renderHammerOverlayHtml(res) {
  if (res.sold) {
    return `
      <div class="hammer-overlay">
        <div class="spark-burst"></div>
        <div class="hammer-stamp">${res.viaRtm ? 'RTM SOLD!' : 'SOLD!'}</div>
        <img class="team-logo-lg" style="margin-bottom:8px;" src="${getTeamLogoUrl(
          res.franchise.id
        )}" alt="${escapeHtml(res.franchise.short)}" />
        <h2 style="font-size:1.85rem;margin-bottom:6px;">${escapeHtml(res.player.name)}</h2>
        <div style="font-size:1.25rem;color:#ffd5d9;margin-bottom:14px;">
          ${res.viaRtm ? 'Matched via RTM by' : 'Bought by'}
          <strong>${escapeHtml(res.franchise.name)}</strong> for
          <strong>${formatCr(res.price)}</strong>
        </div>
        <span class="glass-pill pill-green">✅ Added to ${escapeHtml(res.franchise.short)} Squad</span>
      </div>`;
  }
  return `
    <div class="hammer-overlay">
      <div class="hammer-stamp" style="border-color:var(--warning);background:rgba(251,191,36,0.16);">
        UNSOLD
      </div>
      <h2 style="font-size:1.7rem;margin-bottom:6px;">${escapeHtml(res.player.name)}</h2>
      <p class="muted">Moves to Accelerated Unsold Pool</p>
    </div>`;
}

function syncTimerRingOnce() {
  const r = appState.room;
  if (!r || r.phase !== 'AUCTION') return;
  const circle = document.getElementById('timerCircle');
  const secText = document.getElementById('timerSecondsText');
  const bidBox = document.getElementById('bidCenterBox');
  if (!circle || !secText) return;

  let remainingMs = 0;
  const isClockActive =
    r.roundState === 'BIDDING' ||
    r.roundState === 'RTM_OFFER' ||
    r.roundState === 'RTM_COUNTER' ||
    r.roundState === 'RTM_FINAL';

  const estServerNow = Date.now() + appState.serverClockOffset;
  if (isClockActive && r.timerEndsAt) {
    remainingMs = Math.max(0, r.timerEndsAt - estServerNow);
    // Recover automatically if a mobile WebSocket silently stalled past 0s
    if (
      appState.transportMode === 'ONLINE' &&
      estServerNow - r.timerEndsAt > 3500 &&
      Date.now() - appState.lastServerStateAt > 3500
    ) {
      resyncOnlineRoom(r.code);
    }
  } else if (r.roundState === 'PAUSED') {
    remainingMs = r.remainingOnPauseMs || 0;
  }

  const totalMs =
    r.roundState === 'BIDDING' || r.roundState === 'PAUSED'
      ? (r.settings.bidTimerSec || 12) * 1000
      : 10000;
  const ratio = Math.max(0, Math.min(1, remainingMs / totalMs));
  const dashOffset = Math.round(314.16 * (1 - ratio));
  const secs = Math.ceil(remainingMs / 1000);
  const label = r.roundState === 'PAUSED' ? 'PAUSE' : `${secs}s`;
  const urgent = isClockActive && secs <= 3 && secs > 0;
  const renderKey = `${dashOffset}|${label}|${urgent}`;

  if (appState.lastTimerRenderKey !== renderKey) {
    appState.lastTimerRenderKey = renderKey;
    circle.style.strokeDashoffset = String(dashOffset);
    secText.textContent = label;
    secText.classList.toggle('urgent', urgent);
    if (bidBox) bidBox.classList.toggle('urgent-glow', urgent);
  }

  // Spoken female voice "Going Once / Going Twice" callouts (no text box shown)
  if (r.roundState === 'BIDDING' && r.currentPlayer) {
    const cycleKey = `${r.roundNumber}-${r.queueIndex}-${r.bidHistory?.length || 0}`;
    if (secs === 4 && appState.lastGoingOnceKey !== cycleKey) {
      appState.lastGoingOnceKey = cycleKey;
      voiceAnnouncer.announceGoingOnce();
    } else if (secs === 2 && appState.lastGoingTwiceKey !== cycleKey) {
      appState.lastGoingTwiceKey = cycleKey;
      voiceAnnouncer.announceGoingTwice();
    }
  }

  if (isClockActive && urgent && secs !== appState.lastTickSec) {
    appState.lastTickSec = secs;
    soundFX.playTick();
  } else if (secs > 3) {
    appState.lastTickSec = null;
  }
}

function startSmoothTimerLoop() {
  if (appState.timerRaf) cancelAnimationFrame(appState.timerRaf);
  let lastRunAt = 0;

  const frame = (ts) => {
    const r = appState.room;
    if (!r || r.phase !== 'AUCTION') {
      appState.timerRaf = null;
      return;
    }
    if (!lastRunAt || ts - lastRunAt >= 100) {
      lastRunAt = ts;
      syncTimerRingOnce();
    }
    appState.timerRaf = requestAnimationFrame(frame);
  };

  appState.timerRaf = requestAnimationFrame(frame);
}

/* ==================== COMPLETED / STANDINGS VIEW ==================== */
function renderCompletedView() {
  const r = appState.room;
  const standings = r.standings || [];
  const champion = standings[0];
  const topBuy = [...(r.soldLog || [])]
    .filter((s) => s.sold)
    .sort((a, b) => b.price - a.price)[0];

  appRoot.innerHTML = `
    <div class="glass-surface glass-card liquid-sheen" style="text-align:center;">
      <span class="glass-pill pill-amber">🏆 AUCTION COMPLETE</span>
      ${
        champion
          ? `<div style="margin:12px auto 4px;">
              <img class="team-logo-lg" src="${getTeamLogoUrl(champion.franchise.id)}" alt="${escapeHtml(
              champion.franchise.short
            )}" />
            </div>`
          : ''
      }
      <h1 style="font-family:'Space Grotesk',sans-serif;font-size:2.35rem;margin:8px 0 8px;">
        ${
          champion
            ? `${escapeHtml(champion.franchise.name)} Crowned Auction Champions!`
            : 'Auction Finished'
        }
      </h1>
      <p class="muted">
        ${
          champion
            ? `Manager: ${escapeHtml(champion.ownerName)} • Playing XI Score: ${champion.score}/100 • Avg OVR ${champion.xiAvgRating}`
            : ''
        }
      </p>
      ${
        topBuy
          ? `<div style="margin-top:10px;"><span class="glass-pill pill-red">💎 Top Buy: ${escapeHtml(
              topBuy.player.name
            )} — ${formatCr(topBuy.price)} (${escapeHtml(topBuy.franchise.short)})</span></div>`
          : ''
      }
      <div style="display:flex;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:18px;">
        ${
          r.isHost && r.unsoldCount > 0
            ? `<button class="glass-btn btn-primary" id="reauctionBtn" type="button">
                🔁 Run Accelerated Round (${r.unsoldCount} Unsold Players)
              </button>`
            : ''
        }
        <button class="glass-btn" id="copyStandingsBtn" type="button">📋 Copy Results Summary</button>
        <button class="glass-btn" id="newRoomBtn" type="button">🏠 New Auction</button>
      </div>
    </div>

    <div class="standings-grid">
      ${standings
        .map(
          (st, idx) => `
        <div class="glass-surface glass-card standing-card ${idx === 0 ? 'rank-1' : ''}">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <span class="glass-pill ${idx === 0 ? 'pill-amber' : 'pill-red'}">
              <img class="team-logo-sm" src="${getTeamLogoUrl(st.franchise.id)}" alt="${escapeHtml(
            st.franchise.short
          )}" />
              #${idx + 1} • ${escapeHtml(st.franchise.short)}
            </span>
            <strong style="font-size:1.25rem;" class="tabular">${st.score}/100</strong>
          </div>
          <h3 style="margin-bottom:4px;">${escapeHtml(st.teamName)}</h3>
          <div class="muted" style="font-size:0.84rem;margin-bottom:12px;">
            Manager: ${escapeHtml(st.ownerName)} • Spent ${formatCr(st.totalSpent)} • Left ${formatCr(
            st.purseRemaining
          )}
          </div>
          <div class="role-pills">
            <div class="role-mini"><strong>${st.roles.BAT}</strong><div class="muted">BAT</div></div>
            <div class="role-mini"><strong>${st.roles.WK}</strong><div class="muted">WK</div></div>
            <div class="role-mini"><strong>${st.roles.AR}</strong><div class="muted">AR</div></div>
            <div class="role-mini"><strong>${st.roles.BOWL}</strong><div class="muted">BOWL</div></div>
          </div>
          <div class="field-label" style="margin-top:10px;">Best Playing XI (${st.bestXI.length}/11)</div>
          <div style="display:flex;flex-direction:column;gap:5px;max-height:220px;overflow-y:auto;">
            ${st.bestXI
              .map(
                (entry) => `
              <div style="display:flex;justify-content:space-between;font-size:0.82rem;padding:5px 8px;border-radius:8px;background:rgba(8,7,10,0.5);">
                <span>
                  ${entry.player.overseas ? '✈️ ' : ''}${escapeHtml(entry.player.name)}
                  ${st.captainId === entry.player.id ? ' <strong style="color:#fbbf24;">(C)</strong>' : ''}
                  ${st.viceCaptainId === entry.player.id ? ' <strong style="color:#ff8a93;">(VC)</strong>' : ''}
                  <span class="muted">(${entry.player.role})</span>
                </span>
                <strong class="tabular">${formatCr(entry.price)}</strong>
              </div>`
              )
              .join('')}
          </div>
        </div>`
        )
        .join('')}
    </div>
  `;

  document.getElementById('reauctionBtn')?.addEventListener('click', () =>
    sendWS('REAUCTION_UNSOLD')
  );

  document.getElementById('copyStandingsBtn')?.addEventListener('click', async () => {
    const lines = standings.map(
      (s, i) =>
        `#${i + 1} ${s.franchise.short} (${s.ownerName}): Score ${s.score}/100 | Squad ${s.squadCount} | Purse Left ${formatCr(
          s.purseRemaining
        )}`
    );
    try {
      await copyTextSafe(`IPL Auction Results (Room ${r.code})\n${lines.join('\n')}`);
      showToast('Standings summary copied!');
    } catch {
      showToast('Unable to copy automatically');
    }
  });

  document.getElementById('newRoomBtn')?.addEventListener('click', resetClientSession);
}

/* ==================== MODALS ==================== */
function openSquadModal(teamId) {
  const r = appState.room;
  if (!r) return;
  const team = r.teams.find((t) => t.id === teamId);
  if (!team) return;

  appState.openSquadTeamId = teamId;
  const isMine = team.id === r.myTeamId || (r.localMode && !team.isBot);

  document.getElementById('squadModalTitle').innerHTML = `
    <span style="display:inline-flex;align-items:center;gap:10px;">
      <img class="team-logo-img" src="${getTeamLogoUrl(team.franchise.id)}" alt="${escapeHtml(
    team.franchise.short
  )}" />
      ${escapeHtml(team.franchise.name)} (${escapeHtml(team.franchise.short)})
    </span>`;
  document.getElementById('squadModalSub').textContent = `Manager: ${team.ownerName} • Purse Left: ${formatCr(
    team.purseRemaining
  )} • Overseas: ${team.overseasCount}/${r.settings.maxOverseas}`;

  const body = document.getElementById('squadModalBody');
  if (team.squad.length === 0) {
    body.innerHTML = `<p class="muted">No players bought yet.</p>`;
  } else {
    body.innerHTML = team.squad
      .map((entry, i) => {
        appState.playersById.set(entry.player.id, entry.player);
        const isC = team.captainId === entry.player.id;
        const isVC = team.viceCaptainId === entry.player.id;
        return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:rgba(10,8,10,0.65);border:1px solid rgba(255,118,130,0.18);">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            ${renderPlayerPhotoImg(entry.player, 'player-mini-photo')}
            <div>
              <strong>${i + 1}. ${escapeHtml(entry.player.name)}</strong>
              ${isC ? '<span class="glass-pill pill-amber" style="padding:1px 7px;font-size:0.68rem;">C</span>' : ''}
              ${isVC ? '<span class="glass-pill pill-red" style="padding:1px 7px;font-size:0.68rem;">VC</span>' : ''}
              <div class="muted" style="font-size:0.78rem;">
                ${escapeHtml(entry.player.role)} • ${escapeHtml(entry.player.country)} • OVR ${
          entry.player.rating
        }
              </div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            ${
              isMine
                ? `<button type="button" class="glass-btn btn-xs ${
                    isC ? 'btn-primary' : ''
                  }" data-set-c="${escapeHtml(entry.player.id)}">C</button>
                   <button type="button" class="glass-btn btn-xs ${
                     isVC ? 'btn-primary' : ''
                   }" data-set-vc="${escapeHtml(entry.player.id)}">VC</button>`
                : ''
            }
            <span class="glass-pill pill-red tabular">${formatCr(entry.price)}</span>
          </div>
        </div>`;
      })
      .join('');
    hydratePlayerPhotos(body, appState.playersById);

    if (isMine) {
      body.querySelectorAll('[data-set-c]').forEach((btn) => {
        btn.addEventListener('click', () =>
          sendWS('SET_LEADERSHIP', { captainId: btn.dataset.setC, teamId: team.id })
        );
      });
      body.querySelectorAll('[data-set-vc]').forEach((btn) => {
        btn.addEventListener('click', () =>
          sendWS('SET_LEADERSHIP', { viceCaptainId: btn.dataset.setVc, teamId: team.id })
        );
      });
    }
  }
  document.getElementById('squadModal').hidden = false;
}

function renderPlayersDirectory() {
  const q = document.getElementById('playerSearchInput').value.trim().toLowerCase();
  const role = document.getElementById('playerRoleFilter').value;
  const set = document.getElementById('playerSetFilter').value;

  const filtered = appState.allPlayers.filter((p) => {
    if (role !== 'ALL' && p.role !== role) return false;
    if (set !== 'ALL' && p.set !== set) return false;
    if (q) {
      const hay = `${p.name} ${p.country} ${p.specialty} ${p.style} ${p.lastTeam || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  document.getElementById(
    'playersCountLabel'
  ).textContent = `Showing ${filtered.length} of ${appState.allPlayers.length} real IPL players`;

  const listEl = document.getElementById('playersDirList');
  listEl.innerHTML = filtered
    .map(
      (p) => `
    <div class="dir-player-card">
      ${renderPlayerPhotoImg(p, 'player-mini-photo')}
      <div style="min-width:0;flex:1;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
          <strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(
            p.name
          )}</strong>
          <span class="glass-pill pill-red" style="padding:2px 8px;font-size:0.7rem;">OVR ${
            p.rating
          }</span>
        </div>
        <div class="muted" style="font-size:0.76rem;margin:3px 0;">
          ${FLAG_MAP[p.country] || '🌍'} ${escapeHtml(p.country)} • ${escapeHtml(p.role)}${
        p.lastTeam ? ` • ${escapeHtml(p.lastTeam)}` : ''
      }
        </div>
        <div style="font-size:0.76rem;color:var(--red-soft);">Base: ${formatCr(p.basePrice)}</div>
      </div>
    </div>`
    )
    .join('');

  hydratePlayerPhotos(listEl, appState.playersById);
}

/* ==================== GLOBAL WIRING & KEYBOARD SHORTCUTS ==================== */
document.getElementById('brandHomeBtn').addEventListener('click', () => {
  if (!appState.room) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (confirm('Leave current auction room and return to Home?')) {
    resetClientSession();
  }
});

document.getElementById('voiceToggleBtn').addEventListener('click', (e) => {
  const on = voiceAnnouncer.toggle();
  e.currentTarget.textContent = on ? '🎙️ Voice On' : '🎙️ Voice Off';
});

document.getElementById('soundToggleBtn').addEventListener('click', (e) => {
  const on = soundFX.toggle();
  e.currentTarget.textContent = on ? '🔊 Sound On' : '🔇 Muted';
});

document.getElementById('openPlayersDirBtn').addEventListener('click', () => {
  renderPlayersDirectory();
  document.getElementById('playersModal').hidden = false;
});
document.getElementById('closePlayersModalBtn').addEventListener('click', () => {
  document.getElementById('playersModal').hidden = true;
});
document.getElementById('closeSquadModalBtn').addEventListener('click', () => {
  appState.openSquadTeamId = null;
  document.getElementById('squadModal').hidden = true;
});

['playersModal', 'squadModal'].forEach((id) => {
  document.getElementById(id).addEventListener('click', (e) => {
    if (e.target.id === id) {
      e.target.hidden = true;
      if (id === 'squadModal') appState.openSquadTeamId = null;
    }
  });
});

['playerSearchInput', 'playerRoleFilter', 'playerSetFilter'].forEach((id) => {
  document.getElementById(id).addEventListener('input', renderPlayersDirectory);
});

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') {
    return;
  }
  if (!appState.room || appState.room.phase !== 'AUCTION' || appState.room.roundState !== 'BIDDING') {
    return;
  }
  if (e.code === 'KeyB' || e.code === 'Space') {
    e.preventDefault();
    document.getElementById('placeBidBtn')?.click();
  } else if (e.code === 'KeyP') {
    e.preventDefault();
    document.getElementById('passPlayerBtn')?.click();
  } else if (['Digit1', 'Digit2', 'Digit3', 'Digit4'].includes(e.code)) {
    const idx = Number(e.code.replace('Digit', '')) - 1;
    const optBtns = document.querySelectorAll('.bid-options-grid [data-bid-amount]');
    if (optBtns[idx] && !optBtns[idx].disabled) {
      e.preventDefault();
      optBtns[idx].click();
    }
  }
});

/* ==================== ONLINE SERVER CONFIG MODAL ==================== */
function openServerModal(msg = '') {
  const input = document.getElementById('serverUrlInput');
  const status = document.getElementById('serverStatusText');
  if (input) input.value = getServerBase();
  if (status) {
    status.textContent =
      msg ||
      (isEffectiveOnline()
        ? `Connected: ${getServerBase()}`
        : 'Currently in Offline Mode. Enter a server link or click "Use Render Link" to go online.');
  }
  document.getElementById('serverModal').hidden = false;
}

document.getElementById('onlineServerBtn')?.addEventListener('click', () => openServerModal());
document.getElementById('closeServerModalBtn')?.addEventListener('click', () => {
  document.getElementById('serverModal').hidden = true;
});
document.getElementById('serverModal')?.addEventListener('click', (e) => {
  if (e.target.id === 'serverModal') e.target.hidden = true;
});

document.getElementById('clearServerBtn')?.addEventListener('click', () => {
  localStorage.setItem(SERVER_URL_KEY, OFFLINE_ONLY_SENTINEL);
  appState.serverBaseUrl = '';
  const input = document.getElementById('serverUrlInput');
  if (input) input.value = '';
  setConnectionState('OFFLINE');
  document.getElementById('serverStatusText').textContent =
    'Switched to Offline Mode. Clear or add a link anytime to switch back online.';
  setTimeout(() => {
    document.getElementById('serverModal').hidden = true;
  }, 500);
});

document.getElementById('useDefaultServerBtn')?.addEventListener('click', () => {
  const input = document.getElementById('serverUrlInput');
  if (input) input.value = DEFAULT_CLOUD_SERVER_URL;
  document.getElementById('serverConfigForm')?.requestSubmit();
});

document.getElementById('serverConfigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('serverUrlInput');
  const status = document.getElementById('serverStatusText');
  let url = (input.value || '').trim().replace(/\/+$/, '');
  if (!url) {
    document.getElementById('clearServerBtn')?.click();
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    url = 'https://' + url;
    input.value = url;
  }
  status.textContent = 'Testing connection (free cloud hosts may take up to 20s)...';
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    const res = await fetch(`${url}/api/health`, { cache: 'no-store', signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    appState.serverBaseUrl = url;
    localStorage.setItem(SERVER_URL_KEY, url);
    setConnectionState('ONLINE', { silent: true });
    status.textContent = 'Connected! Switched to Online Mode.';
    showToast('Online server connected!');
    setTimeout(() => {
      document.getElementById('serverModal').hidden = true;
    }, 500);
  } catch (err) {
    appState.serverBaseUrl = url;
    localStorage.setItem(SERVER_URL_KEY, url);
    setConnectionState('OFFLINE', { silent: true });
    status.textContent = `Server unreachable (${err.message}). Switched to Offline Mode automatically — will go online once reachable!`;
  }
});

/* ==================== SERVICE WORKER (SILENT OFFLINE CACHE) ==================== */
if (IS_HTTP_ORIGIN && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

/* ==================== AUTO ONLINE / OFFLINE DETECTION & BOOTSTRAP ==================== */
window.addEventListener('online', () => {
  checkServerConnectivity({ timeoutMs: 12000 });
  if (appState.room && appState.transportMode === 'ONLINE') {
    resyncOnlineRoom(appState.room.code);
  }
});

window.addEventListener('offline', () => {
  setConnectionState('OFFLINE');
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!appState.room) {
    checkServerConnectivity({ timeoutMs: 10000 });
    return;
  }
  if (appState.room.phase === 'AUCTION') {
    startSmoothTimerLoop();
  }
  if (appState.transportMode === 'ONLINE') {
    const wsDead = !appState.ws || appState.ws.readyState !== WebSocket.OPEN;
    const stale = Date.now() - appState.lastServerStateAt > 6000;
    if (wsDead || stale) {
      resyncOnlineRoom(appState.room.code);
    }
  }
});

async function init() {
  // Always populate local 254-player pool & franchises immediately so offline mode works with 0 network
  const setSel = document.getElementById('playerSetFilter');
  for (const s of SET_ORDER) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.label;
    setSel.appendChild(opt);
  }

  const base = getServerBase();
  if (!base || navigator.onLine === false) {
    appState.connectionState = 'OFFLINE';
  }
  updateServerNavButton();
  renderCurrentView();

  if (base) {
    const savedRoom = sessionStorage.getItem('ipl_auction_room_code');
    if (savedRoom) {
      try {
        const joined = await apiFetch('/api/rooms/join', {
          method: 'POST',
          body: JSON.stringify({ code: savedRoom, clientId: appState.clientId }),
        });
        setConnectionState('ONLINE', { silent: true });
        connectWebSocket(joined.code);
        onRoomStateUpdate(joined.state);
        return;
      } catch (err) {
        sessionStorage.removeItem('ipl_auction_room_code');
        if (err.name === 'AbortError' || /fetch|network|link/i.test(err.message)) {
          setConnectionState('OFFLINE', { silent: true });
          return;
        }
      }
    }
    checkServerConnectivity({ timeoutMs: 12000 });
  }
}

// Auto-sync Home cards between Online & Offline, and keep Render awake during live online rooms
setInterval(() => {
  const base = getServerBase();
  if (!base) return;
  if (!appState.room) {
    checkServerConnectivity({ timeoutMs: 10000 });
  } else if (appState.transportMode === 'ONLINE') {
    fetch(`${base}/api/health`, { cache: 'no-store' }).catch(() => {});
  }
}, 18 * 1000);

init();
