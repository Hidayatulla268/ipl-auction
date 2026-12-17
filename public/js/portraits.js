const KNOWN_FRANCHISE_LOGOS = new Set([
  'CSK',
  'MI',
  'RCB',
  'KKR',
  'SRH',
  'RR',
  'DC',
  'PBKS',
  'GT',
  'LSG',
]);

const TEAM_COLORS = {
  CSK: '#fbbf24',
  MI: '#38bdf8',
  RCB: '#ff4d5a',
  KKR: '#c084fc',
  SRH: '#fb923c',
  RR: '#f472b6',
  DC: '#60a5fa',
  PBKS: '#ff6b78',
  GT: '#94a3b8',
  LSG: '#2dd4bf',
};

const SKIN_TONES = ['#e2ad87', '#d1926a', '#c68358', '#f0c4a8', '#b7744c'];
const HAIR_TONES = ['#1b1517', '#2b1e16', '#3d2b1f', '#141418', '#523824'];

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getTeamLogoUrl(franchiseId) {
  if (KNOWN_FRANCHISE_LOGOS.has(franchiseId)) {
    return `./assets/logos/${franchiseId}.svg`;
  }
  return './assets/logos/RCB.svg';
}

export function buildCricketerSvgDataUri(player) {
  const h = hashStr(player?.id || player?.name || 'player');
  const skin =
    player?.country === 'Australia' ||
    player?.country === 'England' ||
    player?.country === 'New Zealand' ||
    player?.country === 'South Africa'
      ? SKIN_TONES[(h % 2 === 0 ? 3 : 0)]
      : SKIN_TONES[h % SKIN_TONES.length];
  const hair = HAIR_TONES[(h >> 3) % HAIR_TONES.length];
  const jersey = TEAM_COLORS[player?.lastTeam] || '#ff4d5a';
  const hasBeard = h % 3 !== 0;
  const roleIcon =
    player?.role === 'BOWL' ? '🔴' : player?.role === 'WK' ? '🧤' : '🏏';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">
    <defs>
      <radialGradient id="bg" cx="35%" cy="25%" r="80%">
        <stop offset="0%" stop-color="${jersey}" stop-opacity="0.45"/>
        <stop offset="100%" stop-color="#12090d" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="kit" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${jersey}"/>
        <stop offset="100%" stop-color="#1a0c12"/>
      </linearGradient>
    </defs>
    <rect width="160" height="160" rx="26" fill="url(#bg)"/>
    <circle cx="80" cy="64" r="46" fill="${jersey}" opacity="0.14"/>
    <path d="M22 160 C26 118 52 106 80 106 C108 106 134 118 138 160 Z" fill="url(#kit)"/>
    <path d="M62 108 L80 124 L98 108" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="3"/>
    <rect x="69" y="88" width="22" height="22" rx="9" fill="${skin}"/>
    <ellipse cx="80" cy="64" rx="26" ry="30" fill="${skin}"/>
    <path d="M52 58 C52 30 108 30 108 58 C102 44 62 42 52 58 Z" fill="${hair}"/>
    ${
      hasBeard
        ? `<path d="M55 68 C56 90 104 90 105 68 C99 82 61 82 55 68 Z" fill="${hair}" opacity="0.88"/>`
        : ''
    }
    <circle cx="69" cy="64" r="2.7" fill="#181214"/>
    <circle cx="91" cy="64" r="2.7" fill="#181214"/>
    <path d="M72 77 Q80 82 88 77" fill="none" stroke="#3a1c1a" stroke-width="2.4" stroke-linecap="round"/>
    <text x="132" y="30" text-anchor="middle" font-size="18">${roleIcon}</text>
  </svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Persistent + in-memory Wikipedia photo cache
const PHOTO_CACHE_KEY = 'ipl_wiki_photo_cache_v1';
let memoryCache = {};
try {
  memoryCache = JSON.parse(localStorage.getItem(PHOTO_CACHE_KEY) || '{}');
} catch {
  memoryCache = {};
}
const inflight = new Map();

function saveCache() {
  try {
    localStorage.setItem(PHOTO_CACHE_KEY, JSON.stringify(memoryCache));
  } catch {
    // ignore storage quota errors
  }
}

export function getCachedPlayerPhotoUrl(player) {
  if (!player) return null;
  const wikiTitle = player.wikiTitle || player.name.replace(/\s+/g, '_');
  const cached = memoryCache[wikiTitle];
  return typeof cached === 'string' && cached.length > 0 ? cached : null;
}

export async function fetchRealPlayerPhoto(player) {
  if (!player) return null;
  const wikiTitle = player.wikiTitle || player.name.replace(/\s+/g, '_');
  if (Object.prototype.hasOwnProperty.call(memoryCache, wikiTitle)) {
    return memoryCache[wikiTitle];
  }
  if (inflight.has(wikiTitle)) {
    return inflight.get(wikiTitle);
  }

  const p = fetch(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(wikiTitle)}`
  )
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      const url = data?.thumbnail?.source || data?.originalimage?.source || null;
      memoryCache[wikiTitle] = url;
      saveCache();
      return url;
    })
    .catch(() => null)
    .finally(() => {
      inflight.delete(wikiTitle);
    });

  inflight.set(wikiTitle, p);
  return p;
}

/**
 * Hydrate all <img data-player-photo="id"> elements inside a container with real Wikipedia photos,
 * keeping their custom SVG cricketer portrait visible until/unless the real photo loads cleanly.
 */
export function hydratePlayerPhotos(container, playersById) {
  if (!container) return;
  const imgs = container.querySelectorAll('img[data-player-photo]');
  imgs.forEach((img) => {
    const pid = img.dataset.playerPhoto;
    if (img.dataset.fallback) {
      img.onerror = () => {
        img.onerror = null;
        img.src = img.dataset.fallback;
        img.classList.remove('photo-loaded');
      };
    }
    const player = playersById.get(pid);
    if (!player) return;

    fetchRealPlayerPhoto(player).then((url) => {
      if (!url || !img.isConnected || img.dataset.playerPhoto !== pid) return;
      if (img.src === url) return;
      const loader = new Image();
      loader.onload = () => {
        if (img.isConnected && img.dataset.playerPhoto === pid) {
          img.src = url;
          img.classList.add('photo-loaded');
        }
      };
      loader.src = url;
    });
  });
}
