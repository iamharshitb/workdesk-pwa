// ── WorkDesk network helpers ──────────────────────────────────────────────
// Firestore keeps its own copy of the data on the device and queues writes
// while there is no network. Two things about that need handling:
//   · a write's promise only settles when the SERVER has it, so awaiting one
//     offline would hang the button that started it → sent()
//   · a read waits up to 10 seconds on a weak signal before it falls back to
//     the saved copy → readDocs() / readDoc()

import { getDocs, getDocsFromCache, getDoc, getDocFromCache }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';

export const isOffline = () => navigator.onLine === false;

const WRITE_WAIT = 3000, READ_WAIT = 2500;
const later = ms => new Promise(r => setTimeout(r, ms));

// Resolves when the server has the write, or once it is safely queued on this
// device. Still rejects if the server refuses it straight away; a refusal that
// comes later is announced as a `wd-sync-error` event.
export function sent(write) {
  let returned = false;
  write.catch(e => { if (returned) window.dispatchEvent(new CustomEvent('wd-sync-error', { detail: e })); });
  return Promise.race([write, later(isOffline() ? 0 : WRITE_WAIT)]).then(v => { returned = true; return v; });
}

// js/offline.js notes when this device has saved everything: from then on, "not in
// the saved copy" means "there is none", and there is no need to wait and see.
const hasAll = () => { try { return !!localStorage.getItem('wd_offline_at'); } catch (e) { return false; } };
let weak = false;                      // the last read timed out, so the next one waits less

async function read(fromServer, fromCache, usable) {
  if (isOffline()) return fromCache();
  const server = fromServer();
  server.catch(() => {});
  const first = await Promise.race([server.catch(() => null), later(weak ? 400 : READ_WAIT).then(() => null)]);
  if (first) { weak = false; return first; }
  weak = true;
  try { const saved = await fromCache(); if (usable(saved)) return saved; } catch (e) { /* nothing saved: keep waiting */ }
  return server;
}
export const readDocs = q => read(() => getDocs(q), () => getDocsFromCache(q), s => !s.empty || hasAll());
const NO_DOC = { exists: () => false, data: () => undefined, metadata: { fromCache: true } };
export const readDoc = ref => read(() => getDoc(ref),
  () => getDocFromCache(ref).catch(e => { if (hasAll()) return NO_DOC; throw e; }), () => true);
