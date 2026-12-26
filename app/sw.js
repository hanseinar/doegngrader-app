// sw.js - gjør siden tilgjengelig uten nett (kjølerom og låve har ofte dårlig dekning)
const CACHE = 'dg-v54';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'core.js', 'view.js', 'settingsui.js', 'ble.js', 'history.js', 'forecast.js', 'subscription.js', 'ota.js', 'demo.js', 'protocol.js', 'logic.js', 'i18n.js', 'ameter.js', 'vendor/beacio-2.2.0.js', 'license.js', 'order.js', 'sync.js', 'version.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Nett først, buffer hvis nettet mangler. Da får brukeren alltid nyeste versjon når det er dekning.
// cache: 'no-cache' (fra dg-v30): nettleserens egen HTTP-buffer (GitHub Pages: 10 min)
// spørres alltid mot serveren, så en ny versjon ikke blir liggende igjen.
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;      // værvarsel o.l. går forbi
  // Firmware og byggeinfo går alltid rett til nettet. Gammel firmware fra
  // bufferen må aldri brukes til oppdatering.
  if (url.pathname.includes('/firmware/') || url.pathname.endsWith('/build.json')) return;
  const req = e.request.mode === 'navigate'
    ? new Request(e.request.url, { cache: 'no-cache', credentials: 'same-origin' })
    : new Request(e.request, { cache: 'no-cache' });
  e.respondWith(answer(e, req));
});

// Frist for nettet når fila også finnes i bufferen (gjennomgang NV2): med svak dekning
// eller en server som ikke svarer, åpnes appen fra bufferen i stedet for å bli stående.
const NAV_WAIT_MS = 4000;    // selve siden
const FILE_WAIT_MS = 8000;   // filene den består av
// Sider som ble åpnet fra bufferen. Resten av filene deres hentes også derfra, så en
// gammel side aldri blandes med nye filer.
const fromCache = new Set();

async function answer(e, req) {
  const nav = e.request.mode === 'navigate';
  const hit = await caches.match(e.request, { ignoreSearch: true });
  if (hit && !nav && fromCache.has(e.clientId)) return hit;
  let late = false, timer = 0;
  const net = fetch(req).then((res) => {
    // bare vellykkede svar i bufferen, ellers kan en feilside bli det som vises uten nett (gjennomgang M6)
    if (res.ok && !late) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  });
  if (!hit) return net;
  const wait = new Promise((resolve) => { timer = setTimeout(() => { late = true; resolve(null); }, nav ? NAV_WAIT_MS : FILE_WAIT_MS); });
  const res = await Promise.race([net.catch(() => null), wait]);
  clearTimeout(timer);
  if (res && res.status < 500) return res;
  if (nav && e.resultingClientId) fromCache.add(e.resultingClientId);
  return hit;
}
