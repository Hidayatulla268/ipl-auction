const CACHE_NAME = 'ipl-auction-v6';
const STATIC_ASSETS = [
  './',
  './index.html',
  './styles/liquid-glass.css',
  './js/app.js',
  './js/portraits.js',
  './js/sound.js',
  './js/voiceAnnouncer.js',
  './shared/auctionEngine.js',
  './shared/roomManager.js',
  './shared/data/franchises.js',
  './shared/data/iplPlayers.js',
  './assets/icon.svg',
  './assets/logos/CSK.svg',
  './assets/logos/MI.svg',
  './assets/logos/RCB.svg',
  './assets/logos/KKR.svg',
  './assets/logos/SRH.svg',
  './assets/logos/RR.svg',
  './assets/logos/DC.svg',
  './assets/logos/PBKS.svg',
  './assets/logos/GT.svg',
  './assets/logos/LSG.svg',
  './manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/ws') ||
    url.pathname.startsWith('/downloads/')
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
