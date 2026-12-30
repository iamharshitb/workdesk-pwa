// ── WorkDesk offline strip ────────────────────────────────────────────────
// A quiet line at the very top of a page: offline, sending, or all sent.
// Nothing shows while everything is normal. Also keeps this device's saved
// copy topped up. Loaded by Home and, through js/shell.js, by every other page.

import { allJobs } from './queue.js';
import { isOffline } from './net.js';
import { showNote } from './ui.js';

const READY = 'wd_offline_at';                    // when this device last saved everything
const TOP_UP = 30 * 60 * 1000;
const get = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const ICONS = {
  off: '<path d="M3 3l18 18M7.2 8.4A5 5 0 0 0 7 18h10.5M10 5.3A6 6 0 0 1 17.7 10 4 4 0 0 1 20.6 16"/>',
  send: '<path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/>',
  ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
};

const bar = document.createElement('div');
bar.className = 'wd-net'; bar.setAttribute('role', 'status'); bar.hidden = true;
document.body.prepend(bar);

let shown = '';
function show(kind, text) {
  if (shown === kind + text) return;
  shown = kind + text;
  bar.hidden = !kind;
  document.body.classList.toggle('has-net', !!kind);
  bar.innerHTML = kind ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[kind]}</svg><span>${text}</span>` : '';
}

let fb = null, live = null, writing = false, wasBusy = false, okTimer = 0, slowTimer = 0, slow = false;
try { slow = sessionStorage.getItem('wd_slow') === '1'; } catch (e) {}      // the page before this one could not get through
const setSlow = on => { slow = on; try { on ? sessionStorage.setItem('wd_slow', '1') : sessionStorage.removeItem('wd_slow'); } catch (e) {} draw(); };

// Is anything still waiting to be sent? Firestore's own queue, then ours.
let asked = 0;
async function watchWrites() {
  if (!fb) return;
  const mine = ++asked;
  let done = false;
  const all = fb.pending().then(() => { done = true; }, () => { done = true; });
  await Promise.race([all, new Promise(r => setTimeout(r, 1200))]);
  if (mine !== asked) return;
  writing = !done; draw();
  if (!done) { await all; if (mine === asked) { writing = false; draw(); } }
}

function draw() {
  const busy = writing || allJobs().length > 0;
  if (isOffline() || slow) {
    wasBusy ||= busy;
    show('off', get(READY) ? 'Offline. Changes are saved here and sent later.' : 'Offline. Connect once so WorkDesk can save a copy here.');
  } else if (busy && (wasBusy || writing)) {
    wasBusy = true; show('send', 'Sending your changes…');
  } else if (wasBusy) {
    wasBusy = false; show('ok', 'All your changes are sent.');
    window.dispatchEvent(new CustomEvent('wd-synced'));
    clearTimeout(okTimer); okTimer = setTimeout(() => { if (shown.startsWith('ok')) show('', ''); }, 3000);
  } else if (!shown.startsWith('ok')) show('', '');
}

// The browser can think it is online while nothing gets through: if the page has
// been running on its saved copy for a while, call that offline too.
window.addEventListener('wd-live', e => {
  live = e.detail; clearTimeout(slowTimer);
  if (live) { setSlow(false); watchWrites(); topUp(); }
  else slowTimer = setTimeout(() => { if (live === false) setSlow(true); }, 8000);
});
window.addEventListener('online', () => { draw(); watchWrites(); topUp(); setTimeout(() => window.dispatchEvent(new CustomEvent('wd-synced')), 1500); });
window.addEventListener('offline', () => { draw(); watchWrites(); });
window.addEventListener('wd-jobs', () => draw());
window.addEventListener('wd-sync-error', e => {
  console.error('A change was refused:', e.detail);
  showNote('One change could not be saved and was undone. Please check it.', 5000);
});

// The pages themselves are saved by sw.js; on the very first visit that takes a moment.
async function appSaved() {
  for (let i = 0; i < 20; i++) {
    const reg = await navigator.serviceWorker.getRegistration();      // after an update, the old sw.js runs until its last request ends
    if (reg && reg.active && !reg.waiting && !reg.installing && (await caches.keys()).some(k => k.startsWith('workdesk-app-'))) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}

let toppingUp = false;
async function topUp() {
  if (toppingUp || !fb || !fb.save || isOffline() || Date.now() - Number(get(READY) || 0) < TOP_UP) return;
  toppingUp = true;
  try { if (await fb.save() && await appSaved()) localStorage.setItem(READY, String(Date.now())); } catch (e) { /* next time */ }
  toppingUp = false;
}

draw();
(async () => {
  try {
    const [m, f] = await Promise.all([import('./firebase.js'), import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js')]);
    fb = { pending: () => f.waitForPendingWrites(m.db), save: m.saveForOffline };
    m.onUserReady(() => { watchWrites(); setTimeout(topUp, 4000); });
  } catch (e) { console.warn('Offline helper not started:', e); }
})();
