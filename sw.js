// ── WorkDesk service worker v13 ───────────────────────────────────────────
// Online, everything comes from the network, as it always has: a new version
// shows up as soon as GitHub Pages has it. Alongside that, a full copy of the
// app is kept on the device and used when the network is missing or too slow.
//
// The copy is replaced as a whole (every file fetched, then swapped), at most
// every 10 minutes, so it is always one consistent version. Nothing here needs
// a version bump when a page changes. A NEW FILE must be added to APP below.
//
// It never touches Firestore's traffic; js/firebase.js looks after the data.

const APP = [
  'index.html', 'input.html', 'calendar.html', 'projects.html', 'report.html', 'ideas.html', 'help.html', 'backup.html',
  'cards.html', 'snake.html', 'quiz.html', 'space.html', 'manifest.json',
  'css/style.css', 'css/themes.css', 'css/ui.css',
  'js/firebase.js', 'js/net.js', 'js/queue.js', 'js/offline.js', 'js/ui.js', 'js/pulse.js', 'js/shell.js', 'js/theme.js',
  'js/routines.js', 'js/slide.js', 'js/sounds.js',
  'fonts/roboto-latin.woff2', 'fonts/doto-digits.woff2',
  'icons/icon-mark.svg', 'icons/favicon.svg', 'icons/favicon.ico', 'icons/icon-192.png',
];
// Fixed versions, so a saved one never goes out of date.
const LIBS = [
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js',
  'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js',
  'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js',
  'https://cdn.jsdelivr.net/npm/pptxgenjs@3.12.0/dist/pptxgen.bundle.js',
];
const APP_CACHE = 'workdesk-app-', LIB_CACHE = 'workdesk-libs-1';
const REFRESH_EVERY = 10 * 60 * 1000, PAGE_WAIT = 3500, FILE_WAIT = 7000, SIGNIN_WAIT = 3500;
const ROOT = new URL('./', self.location).href;
const later = ms => new Promise(r => setTimeout(r, ms));

// ── the saved copy ────────────────────────────────────────────────────────
// Other apps can live on the same domain, so only ever touch our own caches.
const appCaches = async () => (await caches.keys()).filter(k => k.startsWith(APP_CACHE)).sort();
const savedAt = name => Number((name || '').slice(APP_CACHE.length)) || 0;

let refreshing = null;
function refreshApp(force) {
  return refreshing ||= (async () => {
    const have = (await appCaches()).pop();
    if (!force && have && Date.now() - savedAt(have) < REFRESH_EVERY) return;
    const files = await Promise.all(APP.map(async f => {
      const res = await fetch(ROOT + f, { cache: 'no-cache' });
      if (!res.ok) throw new Error(f + ' ' + res.status);
      return [ROOT + f, res];
    }));
    const name = APP_CACHE + Date.now(), cache = await caches.open(name);
    try { await Promise.all(files.map(([url, res]) => cache.put(url, res))); }
    catch (e) { await caches.delete(name); throw e; }
    for (const old of await appCaches()) if (old !== name) await caches.delete(old);
  })().catch(e => console.warn('Offline copy not refreshed:', e.message)).finally(() => { refreshing = null; });
}
async function fromApp(url) {
  const name = (await appCaches()).pop(); if (!name) return null;
  const u = new URL(url), path = u.pathname.endsWith('/') ? u.pathname + 'index.html' : u.pathname;
  return (await caches.open(name)).match(u.origin + path);
}

async function lib(url) {
  const cache = await caches.open(LIB_CACHE), have = await cache.match(url);
  if (have) return have;
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (res.ok) await cache.put(url, res.clone());
  return res;
}
const saveLibs = () => Promise.allSettled(LIBS.map(lib));

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(Promise.all([refreshApp(true), saveLibs()]));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('workdesk-') && !k.startsWith(APP_CACHE) && k !== LIB_CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// ── requests ──────────────────────────────────────────────────────────────
// Pages that were opened from the saved copy get their files from it too, so a
// signal that comes and goes can't mix two versions.
const savedPages = new Set();
// After one page timed out, don't make the next ones wait as long.
let weakUntil = 0;
const weak = () => Date.now() < weakUntil;

async function appFile(e) {
  const req = e.request, page = req.mode === 'navigate';
  if (!page && savedPages.has(e.clientId)) { const hit = await fromApp(req.url); if (hit) return hit; }
  const net = fetch(req);
  net.catch(() => {});
  const res = await Promise.race([net.catch(() => null), later(page ? (weak() ? 1000 : PAGE_WAIT) : FILE_WAIT).then(() => null)]);
  if (res && res.status < 500) {
    weakUntil = 0;
    if (page) e.waitUntil(Promise.all([refreshApp(false), saveLibs()]));
    return res;
  }
  const hit = await fromApp(req.url);
  if (!hit) return res || net;
  if (page) { weakUntil = Date.now() + 60000; if (e.resultingClientId) savedPages.add(e.resultingClientId); }
  return hit;
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  // On a weak signal the sign-in check can hang for half a minute, and nothing
  // loads until it ends. Cut it short: the saved sign-in is used instead.
  if (/^(identitytoolkit|securetoken)\.googleapis\.com$/.test(url.hostname) && !url.pathname.endsWith('accounts:signUp')) {
    e.respondWith(Promise.race([fetch(req), later(weak() ? 300 : SIGNIN_WAIT).then(() => Response.error())]));
    return;
  }
  if (req.method !== 'GET') return;
  if (LIBS.includes(url.href)) e.respondWith(lib(url.href));
  else if (req.url.startsWith(ROOT)) e.respondWith(appFile(e));
});

// Tapping a task notification (maybeShowTaskNotification() in index.html) focuses
// an open WorkDesk tab, or opens Home. Notifications go through this worker
// because the plain Notification() constructor throws on Android Chrome.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const client of list) if (client.url.startsWith(ROOT) && 'focus' in client) return client.focus();
      if (self.clients.openWindow) return self.clients.openWindow(ROOT + 'index.html');
    })
  );
});
