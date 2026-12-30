import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import {
  getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  collection, doc, updateDoc, deleteDoc, onSnapshot, query, orderBy, setDoc,
  getDocsFromServer, getDocFromServer, runTransaction, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { getAuth, signInAnonymously, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { isOffline, sent, readDocs, readDoc } from "./net.js";
import { allJobs, jobsFor, addJob, dropJobs, applyJob, withJobs, weekChange, calendarChange, parseCalendar, dayStr } from "./queue.js";

// ── CONFIG ────────────────────────────────────────────────────────────────
const firebaseConfig = {
  apiKey: "AIzaSyAYz6qdqMDgHmstAB-Dbh1ByJBMjjR8Fsw",
  authDomain: "workdesk-ba979.firebaseapp.com",
  projectId: "workdesk-ba979",
  storageBucket: "workdesk-ba979.firebasestorage.app",
  messagingSenderId: "300966370113",
  appId: "1:300966370113:web:c444bfaeaf4c28b2da5fc0"
};
export const WORKSPACE_ID = "harshit-team-2026";
export const DELETE_PASSWORD = "workdesk@delete";
const ARCHIVE_AFTER_DAYS = 90;

const app  = initializeApp(firebaseConfig);
// Keep a copy of the data on this device, shared by all open tabs. Reads work
// without a network and writes wait here until there is one. Browsers that
// can't store it (some private windows) work online only, as before.
function openDb() {
  try {
    return initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  } catch (e) { console.warn('No offline copy on this browser:', e); return getFirestore(app); }
}
export const db   = openDb();
const auth = getAuth(app);

// The very first sign-in needs a network; if there is none, try again when it is back.
let _signingIn = null;
function signIn() {
  return _signingIn ||= signInAnonymously(auth).catch(e => {
    console.warn('Sign-in is waiting for a network:', e);
    window.addEventListener('online', signIn, { once: true });
  }).finally(() => { _signingIn = null; });
}
export function onUserReady(cb) {
  onAuthStateChanged(auth, user => {
    if (user) { cb(user); sendJobs(); }
    else signIn();
  });
}

// The time to stamp on a write. Online the server's clock is best; offline it
// would be the moment of reconnecting, so a task finished on Monday could count
// for the week it was sent in.
const stamp = () => (cutOff() ? Timestamp.now() : serverTimestamp());
const dataOf = d => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) });

// No network, or one that lets nothing through.
const cutOff = () => isOffline() || _live === false;

// Whether what is on screen has been confirmed by the server (js/offline.js listens).
let _live = null;
function setLive(on) { if (on !== _live) { _live = on; window.dispatchEvent(new CustomEvent('wd-live', { detail: on })); } }

// ── CHANGES TO SHARED LISTS (see js/queue.js) ─────────────────────────────
// Applied to the server's latest version in a transaction, so two people (or
// one person's two devices) can both change a list and keep both changes.
const refOf = path => doc(db, "workspaces", WORKSPACE_ID, ...path.split('/'));
// queued changes are plain text, so a moment in one is { ms }
const revive = p => (p.completedAt?.ms ? { ...p, completedAt: Timestamp.fromMillis(p.completedAt.ms) } : p);
const taskOf = d => (jobsFor('tasks/' + d.id).length ? revive(withJobs('tasks/' + d.id, dataOf(d))) : dataOf(d));
let _sending = false, _retry = null, _attempt = 0;
const SEND_WAIT = 10000;                         // a request that got lost on a weak signal never answers

async function sendJobs() {
  clearTimeout(_retry);
  if (_sending || !auth.currentUser || !allJobs().length) return;
  if (isOffline()) return;                       // the `online` event brings us back
  _sending = true;
  const mine = ++_attempt;
  const run = async () => {
    while (allJobs().length && mine === _attempt) {
      const path = allJobs()[0].path, jobs = allJobs().filter(j => j.path === path), ref = refOf(path);
      try {
        const send = runTransaction(db, async tx => {
          const snap = await tx.get(ref);
          if (mine !== _attempt) throw new Error('given up');      // a later try has taken over
          let data = snap.exists() ? snap.data() : {}, patch = {};
          for (const j of jobs) { const p = applyJob(j, data); if (p) { data = { ...data, ...p }; patch = { ...patch, ...revive(p) }; } }
          if (Object.keys(patch).length) tx.set(ref, patch, { merge: true });
        });
        send.catch(() => {});
        await Promise.race([send, new Promise((_, no) => setTimeout(no, SEND_WAIT, new Error('no answer')))]);
      } catch (e) {
        if (e.code !== 'permission-denied' && e.code !== 'invalid-argument') throw e;
        dropJobs(jobs.map(j => j.id));           // the server will never take it: say so rather than retry for ever
        window.dispatchEvent(new CustomEvent('wd-sync-error', { detail: e }));
        continue;
      }
      await Promise.race([getDocFromServer(ref).catch(() => {}), new Promise(r => setTimeout(r, 5000))]);   // bring the saved copy up to date first, so nothing flickers back
      dropJobs(jobs.map(j => j.id));
    }
  };
  let again = 0;
  try {
    // one tab at a time
    if (navigator.locks) await navigator.locks.request('wd-jobs', run); else await run();
  } catch (e) { _attempt++; again = e.message === 'no answer' ? 1000 : 15000; }
  _sending = false;
  if (allJobs().length) _retry = setTimeout(sendJobs, again);
}
window.addEventListener('online', () => setTimeout(sendJobs, 500));
window.addEventListener('wd-live', e => { if (e.detail) sendJobs(); });

function wsCol(name) { return collection(db, "workspaces", WORKSPACE_ID, name); }
function wsDoc(name, id) { return doc(db, "workspaces", WORKSPACE_ID, name, id); }

// ── ACTIVE TASK FILTER ────────────────────────────────────────────────────
function isActiveTask(task) {
  if (task.status !== 'done') return true;
  const completedAt = task.completedAt;
  if (!completedAt) return true;
  const completedDate = completedAt.toDate ? completedAt.toDate() : new Date(completedAt);
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - ARCHIVE_AFTER_DAYS);
  return completedDate >= cutoff;
}

// ── MEMBERS ───────────────────────────────────────────────────────────────
export async function getMembers() {
  const snap = await readDocs(query(wsCol("members"), orderBy("createdAt")));
  return snap.docs.map(dataOf);
}
export async function addMember(name) {
  const ref = doc(wsCol("members"));
  await sent(setDoc(ref, { name, createdAt: stamp() }));
  return ref.id;
}
export async function deleteMember(id) {
  await sent(deleteDoc(wsDoc("members", id)));
}

// ── TASKS: full history ───────────────────────────────────────────────────
export async function getTasks() {
  const snap = await readDocs(query(wsCol("tasks"), orderBy("createdAt", "desc")));
  return snap.docs.map(taskOf);
}

// ── TASKS: real-time active listener ─────────────────────────────────────
// The first call usually comes from this device's saved copy, the next from
// the server. The callback gets:
//   tasks, changes   as always
//   live             false while showing the saved copy
//   catchUp          true for the changes that bring the saved copy up to date
//                    after opening the app: not news, so no chime
//   hold(id, patch)  keep a routine's weekly reset on this device (see below)
export function onTasksChanged(callback) {
  const q = query(wsCol("tasks"), orderBy("createdAt", "desc"));
  let isFirstSnapshot = true, caughtUp = false, wasLive = null, lastSnap = null, queued = '';
  const unsub = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
    const live = !snap.metadata.fromCache;
    const docChanges = snap.docChanges();
    setLive(live);
    if (live) { held.clear(); mendTouched(snap); }
    if (!isFirstSnapshot && !docChanges.length && live === wasLive) return;   // only "sent" flags changed
    wasLive = live;
    known.clear();
    snap.docs.forEach(d => known.set(d.id, d.data().status || 'todo'));
    lastSnap = snap;
    const tasks = snap.docs.map(taskOf).filter(isActiveTask);
    const changes = isFirstSnapshot
      ? []
      : docChanges.map(change => ({ type: change.type, task: taskOf(change.doc) }));
    isFirstSnapshot = false;
    const catchUp = !caughtUp;
    if (live) caughtUp = true;
    callback({ tasks, changes, live, catchUp, hold });
  });
  window.addEventListener('wd-jobs', () => {          // a queued change to a task was added or sent
    const now = allJobs().filter(j => j.path.startsWith('tasks/')).map(j => j.id).join();
    if (now === queued) return;
    queued = now;
    if (lastSnap) callback({ tasks: lastSnap.docs.map(taskOf).filter(isActiveTask), changes: [], live: !!wasLive, catchUp: !caughtUp, hold });
  });
  return unsub;
}

// The status each task had when we last heard, whatever the page has done to its own copy.
const known = new Map();

// A new week resets routines (js/routines.js). From the saved copy that reset
// may be old news, so it is only shown, not written: otherwise a phone that was
// offline would undo what others finished since. If the person then ticks such a
// routine, reset and tick go into the merge queue together.
const held = new Map();
function hold(id, patch) { held.set(id, patch); return Promise.reject(new Error('kept on this device until the server answers')); }

// Two people can each finish their part of one task while offline. Both parts
// arrive, but neither device knew the task was complete. Settle that here.
const TOUCHED = 'wd_touched';
const touched = () => { try { return JSON.parse(localStorage.getItem(TOUCHED) || '[]'); } catch (e) { return []; } };
const setTouched = ids => { try { localStorage.setItem(TOUCHED, JSON.stringify(ids)); } catch (e) {} };
function mendTouched(snap) {
  const ids = touched(); if (!ids.length) return;
  const left = [];
  for (const id of ids) {
    const d = snap.docs.find(x => x.id === id); if (!d) continue;
    if (d.metadata.hasPendingWrites) { left.push(id); continue; }
    const t = d.data(), parts = (t.members || []).map(m => (t.memberStatus || {})[m.id] || 'todo');
    const all = parts.length > 0 && parts.every(p => p === 'done');
    if (all && t.status !== 'done') updateDoc(d.ref, { status: 'done', completedAt: serverTimestamp() }).catch(() => {});
    else if (!all && parts.length && t.status === 'done') updateDoc(d.ref, { status: 'inprog', completedAt: null }).catch(() => {});
  }
  setTouched(left);
}

// ── WRITE OPERATIONS ──────────────────────────────────────────────────────
export async function addTask(data) {
  const month = new Date().toISOString().slice(0, 7);
  const memberStatus = {};
  (data.members || []).forEach(m => { memberStatus[m.id] = 'todo'; });
  const ref = doc(wsCol("tasks"));
  await sent(setDoc(ref, {
    ...data, status: "todo", memberStatus, month,
    dueDate: data.dueDate || null,
    createdAt: stamp(), completedAt: null,
  }));
  return ref.id;
}

export async function updateTask(id, data) {
  const upd = { ...data };
  if (data.status === "done") upd.completedAt = stamp();
  // This week's reset is not confirmed yet: queue both as one change (see `routine` in js/queue.js).
  const path = 'tasks/' + id, reset = held.get(id) || jobsFor(path)[0]?.args.reset;
  if (reset) {
    const parts = { ...(data.memberStatus || {}) }, rest = {};
    for (const [k, v] of Object.entries(data)) { if (k.startsWith('memberStatus.')) parts[k.slice(13)] = v; else if (k !== 'memberStatus' && k !== 'completedAt') rest[k] = v; }
    addJob(path, 'routine', { reset, parts, rest, at: Date.now() });
    sendJobs();
    return;
  }
  if (cutOff() && known.get(id) === upd.status && upd.status !== 'done') {
    delete upd.status;                            // unchanged here, so don't overwrite what others set meanwhile
  }
  if (cutOff() && Object.keys(upd).some(k => k.startsWith('memberStatus'))) setTouched([...new Set([...touched(), id])]);
  if (Object.keys(upd).length) await sent(updateDoc(wsDoc("tasks", id), upd));
}

export async function deleteTask(id, password) {
  if (password !== DELETE_PASSWORD) throw new Error("Incorrect password");
  await sent(deleteDoc(wsDoc("tasks", id)));
}

// ── USER DATA: notes + timer (synced per user across devices) ─────────────
// Stored at: /workspaces/{id}/users/{userName}
// Contains: { notes: string, timer: { total, left, running, savedAt } }

function userDoc(userName) {
  // Use lowercase trimmed name as document ID
  return doc(db, "workspaces", WORKSPACE_ID, "users", userName.toLowerCase().trim());
}

const userPath = userName => 'users/' + userName.toLowerCase().trim();
// The week each person's page was last shown, so a save can be read as "what changed".
const shownWeek = new Map();
function forPage(userName, data) {
  const path = userPath(userName), out = withJobs(path, data);
  shownWeek.set(path, out.sprint ? { week: out.sprint.week, ids: [...(out.sprint.ids || [])] } : null);
  return out;
}

export async function getUserData(userName) {
  if (!userName) return {};
  let data = {};
  try {
    const snap = await readDoc(userDoc(userName));
    if (snap.exists()) data = snap.data();
  } catch(e) {
    console.warn('getUserData failed:', e);
  }
  return forPage(userName, data);
}

export async function saveUserData(userName, data) {
  if (!userName) return;
  const { sprint, sprintPrev, ...rest } = data;
  if (sprint) {
    // sprintPrev is worked out from the server's copy when the change is applied
    const path = userPath(userName);
    addJob(path, 'week', weekChange(shownWeek.get(path), sprint));
    shownWeek.set(path, { week: sprint.week, ids: [...(sprint.ids || [])] });
    sendJobs();
  } else if (sprintPrev) rest.sprintPrev = sprintPrev;
  // setDoc with merge:true creates the doc if it doesn't exist,
  // or merges the fields if it does — no separate create/update needed
  if (Object.keys(rest).length) await sent(setDoc(userDoc(userName), rest, { merge: true }));
}

// Listen to a document that has a merge queue: the callback gets the saved copy
// plus this device's unsent changes, and is only called when that differs.
function onMerged(ref, path, callback) {
  let data = null, last;
  const emit = () => {
    if (data === null) return;
    const out = withJobs(path, data), key = JSON.stringify(out);
    if (key === last) return;
    last = key; callback(out);
  };
  const unsub = onSnapshot(ref, { includeMetadataChanges: true }, snap => {
    setLive(!snap.metadata.fromCache);
    data = snap.exists() ? snap.data({ serverTimestamps: 'estimate' }) : {};
    emit();
  });
  window.addEventListener('wd-jobs', emit);
  return () => { unsub(); window.removeEventListener('wd-jobs', emit); };
}

// Real-time listener for user data (notes update across devices instantly)
export function onUserDataChanged(userName, callback) {
  if (!userName) return () => {};
  return onMerged(userDoc(userName), userPath(userName), data => callback(forPage(userName, data)));
}

// ── STREAK ────────────────────────────────────────────────────────────────
// Stored at: /workspaces/{id}/streak
// { currentStreak, lastCompletedDate (YYYY-MM-DD), longestStreak }
function streakDoc() {
  return doc(db, "workspaces", WORKSPACE_ID, "meta", "streak");
}

const NO_STREAK = { currentStreak: 0, lastCompletedDate: null, longestStreak: 0 };
export async function getStreak() {
  let data = NO_STREAK;
  try {
    const snap = await readDoc(streakDoc());
    if (snap.exists()) data = snap.data();
  } catch(e) { /* offline and never loaded here */ }
  return withJobs('meta/streak', data);
}

// The rules (weekends, the top three) are nextStreak() in js/queue.js.
export async function recordTaskCompletion(completedBy) {
  const day = dayStr(new Date());
  const data = await getStreak();
  if (data.lastCompletedDate === day) return data; // already recorded today
  addJob('meta/streak', 'streak', { day, by: completedBy || '' });
  sendJobs();
  return withJobs('meta/streak', data);
}

// ── TASK COMMENTS ─────────────────────────────────────────────────────────
// Stored at: /workspaces/{id}/tasks/{taskId}/comments
function commentsCol(taskId) {
  return collection(db, "workspaces", WORKSPACE_ID, "tasks", taskId, "comments");
}

export async function addComment(taskId, author, text) {
  await sent(setDoc(doc(commentsCol(taskId)), {
    author, text: text.slice(0, 200),
    createdAt: stamp()
  }));
}

export async function updateComment(taskId, commentId, newText) {
  await sent(updateDoc(
    doc(db, "workspaces", WORKSPACE_ID, "tasks", taskId, "comments", commentId),
    { text: newText.slice(0, 200), editedAt: stamp() }
  ));
}

export async function deleteComment(taskId, commentId) {
  await sent(deleteDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", taskId, "comments", commentId)));
}

export function onCommentsChanged(taskId, callback) {
  const q = query(commentsCol(taskId), orderBy("createdAt", "asc"));
  let first = true, wasLive;
  return onSnapshot(q, { includeMetadataChanges: true }, snap => {
    const live = !snap.metadata.fromCache;
    if (!first && !snap.docChanges().length && live === wasLive) return;
    first = false; wasLive = live;
    callback(snap.docs.map(dataOf), { live });    // not live and empty: these notes were never opened on this device
  });
}

// ── REMINDER ──────────────────────────────────────────────────────────────
// Stored as a field on the task: reminder: { date, time, snoozedUntil, active }
export async function setReminder(taskId, date, time, setBy) {
  await sent(updateDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", taskId), {
    reminder: { date, time, active: true, snoozedUntil: null, setBy: setBy || '' }
  }));
}

export async function snoozeReminder(taskId, newDate, newTime) {
  await sent(updateDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", taskId), {
    'reminder.snoozedUntil': `${newDate}T${newTime}`,
    'reminder.date': newDate,
    'reminder.time': newTime,
    'reminder.active': true
  }));
}

export async function dismissReminder(taskId) {
  await sent(updateDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", taskId), {
    'reminder.active': false
  }));
}

// ── CALENDAR: dedicated collection ───────────────────────────────────────────
// Stored at: /workspaces/{id}/calendar/shared
// This avoids permission issues with the users subcollection

function calendarDoc() {
  return doc(db, "workspaces", WORKSPACE_ID, "calendar", "shared");
}

// The calendar as the page last got it, so a save can be read as "what changed".
// Kept as text because the page edits the object it is given.
let shownCalendar = '{}';
function calendarForPage(data) {
  const events = parseCalendar(data);
  shownCalendar = JSON.stringify(events);
  return events;
}

export async function saveCalendarData(events) {
  const change = calendarChange(JSON.parse(shownCalendar), events);
  if (!change.ops.length) return;
  shownCalendar = JSON.stringify(events);
  addJob('calendar/shared', 'calendar', change);
  sendJobs();
}

export function onCalendarDataChanged(callback) {
  return onMerged(calendarDoc(), 'calendar/shared', data => callback(calendarForPage(data)));
}

// ── CALENDAR: read-only access for other pages ─────────────────────────────
export async function getCalendarEvents() {
  try {
    const snap = await readDoc(calendarDoc());
    return parseCalendar(withJobs('calendar/shared', snap.exists() ? snap.data() : {}));
  } catch(e) {
    console.warn('getCalendarEvents failed:', e);
    return parseCalendar(withJobs('calendar/shared', {}));
  }
}

export function onCalendarChanged(callback) {
  return onCalendarDataChanged(callback);
}

// ── ANNOUNCEMENTS ─────────────────────────────────────────────────────────
// Stored at: /workspaces/{id}/meta/announcement
// { text, postedBy, postedAt, id }

function announcementDoc() {
  return doc(db, "workspaces", WORKSPACE_ID, "meta", "announcement");
}

export async function postAnnouncement(text, author) {
  const id = Date.now().toString();
  const data = { text, author, postedAt: stamp(), id };
  // Save as current announcement
  await sent(setDoc(announcementDoc(), data));
  // Also save to history (keep last 5)
  const histCol = collection(db, "workspaces", WORKSPACE_ID, "meta", "announcement", "history");
  await sent(setDoc(doc(histCol, id), data));
  if (isOffline()) return;                       // the next post online does the trimming
  // Trim history to last 5
  try {
    const snap = await getDocsFromServer(query(histCol, orderBy("postedAt", "desc")));
    const toDelete = snap.docs.slice(5);
    for (const d of toDelete) await deleteDoc(d.ref);
  } catch(e) {}
}

export async function getAnnouncementHistory() {
  try {
    const histCol = collection(db, "workspaces", WORKSPACE_ID, "meta", "announcement", "history");
    const snap = await readDocs(query(histCol, orderBy("postedAt", "desc")));
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch(e) { return []; }
}

export async function clearAnnouncement() {
  await sent(setDoc(announcementDoc(), { text: '', author: '', id: '' }, { merge: false }));
}

export function onAnnouncementChanged(callback) {
  return onSnapshot(announcementDoc(), snap => {
    callback(snap.exists() ? snap.data() : null);
  });
}

// ── BACKUP & RESTORE ──────────────────────────────────────────────────────

const NEEDS_NET = 'You are offline. This needs a connection, so that nothing is missed.';

// Straight from the server: the saved copy on a device doesn't hold every comment.
export async function exportBackup() {
  if (isOffline()) throw new Error(NEEDS_NET);
  // Fetch all tasks (no date filter — full history)
  const tasksSnap = await getDocsFromServer(collection(db, "workspaces", WORKSPACE_ID, "tasks"));
  const tasks = [];
  for (const taskDoc of tasksSnap.docs) {
    const task = { id: taskDoc.id, ...taskDoc.data() };
    // Also fetch comments for each task
    const commentsSnap = await getDocsFromServer(collection(db, "workspaces", WORKSPACE_ID, "tasks", taskDoc.id, "comments"));
    task._comments = commentsSnap.docs.map(c => ({ id: c.id, ...c.data() }));
    tasks.push(task);
  }

  // Fetch members
  const membersSnap = await getDocsFromServer(collection(db, "workspaces", WORKSPACE_ID, "members"));
  const members = membersSnap.docs.map(d => ({ id: d.id, ...d.data() }));

  // Fetch user data (avatars, badges, notes)
  const usersSnap = await getDocsFromServer(collection(db, "workspaces", WORKSPACE_ID, "users"));
  const users = usersSnap.docs.map(d => ({ id: d.id, ...d.data() }));

  // Fetch calendar
  const calSnap = await getDocFromServer(doc(db, "workspaces", WORKSPACE_ID, "calendar", "shared"));
  const calendar = calSnap.exists() ? calSnap.data() : {};

  // Fetch streak
  const streakSnap = await getDocFromServer(doc(db, "workspaces", WORKSPACE_ID, "meta", "streak"));
  const streak = streakSnap.exists() ? streakSnap.data() : {};

  // Fetch announcement
  const annSnap = await getDocFromServer(doc(db, "workspaces", WORKSPACE_ID, "meta", "announcement"));
  const announcement = annSnap.exists() ? annSnap.data() : {};

  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    workspaceId: WORKSPACE_ID,
    tasks,
    members,
    users,
    calendar,
    streak,
    announcement,
  };
}

export async function restoreBackup(backup) {
  if (!backup || backup.workspaceId !== WORKSPACE_ID) {
    throw new Error('Invalid backup file or wrong workspace');
  }
  if (isOffline()) throw new Error(NEEDS_NET);

  const results = { tasks: 0, members: 0, users: 0, calendar: false, errors: [] };

  // Restore tasks (setDoc with merge to avoid overwriting newer data)
  for (const task of (backup.tasks || [])) {
    try {
      const { id, _comments, ...taskData } = task;
      // Convert any plain timestamp objects back (they serialize as {seconds, nanoseconds})
      await setDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", id), taskData, { merge: true });
      // Restore comments
      for (const comment of (_comments || [])) {
        const { id: cid, ...cData } = comment;
        await setDoc(doc(db, "workspaces", WORKSPACE_ID, "tasks", id, "comments", cid), cData, { merge: true });
      }
      results.tasks++;
    } catch(e) {
      results.errors.push(`Task ${task.id}: ${e.message}`);
    }
  }

  // Restore members
  for (const member of (backup.members || [])) {
    try {
      const { id, ...mData } = member;
      await setDoc(doc(db, "workspaces", WORKSPACE_ID, "members", id), mData, { merge: true });
      results.members++;
    } catch(e) {
      results.errors.push(`Member ${member.id}: ${e.message}`);
    }
  }

  // Restore user data
  for (const user of (backup.users || [])) {
    try {
      const { id, ...uData } = user;
      await setDoc(doc(db, "workspaces", WORKSPACE_ID, "users", id), uData, { merge: true });
      results.users++;
    } catch(e) {
      results.errors.push(`User ${user.id}: ${e.message}`);
    }
  }

  // Restore calendar
  if (backup.calendar && Object.keys(backup.calendar).length) {
    await setDoc(doc(db, "workspaces", WORKSPACE_ID, "calendar", "shared"), backup.calendar, { merge: true });
    results.calendar = true;
  }

  return results;
}

// ── PROJECTS ──────────────────────────────────────────────────────────────
export async function getProjects() {
  try {
    const snap = await readDocs(wsCol("projects"));
    return snap.docs.reduce((acc, d) => { acc[d.id] = d.data(); return acc; }, {});
  } catch(e) { return {}; }
}

export async function setProjectComplete(projectName, completedMonth) {
  // completedMonth = 'YYYY-MM' — project hides from reports after this month
  await sent(setDoc(doc(db, "workspaces", WORKSPACE_ID, "projects", btoa(projectName)), {
    name: projectName,
    completedMonth,
    completedAt: stamp(),
  }));
}

export async function reopenProject(projectName) {
  await sent(deleteDoc(doc(db, "workspaces", WORKSPACE_ID, "projects", btoa(projectName))));
}

// ── READY FOR OFFLINE ─────────────────────────────────────────────────────
// Firestore only saves what a page has asked for. Ask for the rest now and then,
// so that a page nobody has opened on this device still has something to show.
export async function saveForOffline() {
  if (isOffline()) return false;
  const got = await Promise.allSettled([
    ...["members", "tasks", "projects", "projectMeta", "users"].map(c => getDocsFromServer(wsCol(c))),
    getDocsFromServer(query(wsCol("ideas"), orderBy("createdAt", "desc"))),
    ...[calendarDoc(), streakDoc(), announcementDoc()].map(d => getDocFromServer(d)),
  ]);
  return got.every(r => r.status === 'fulfilled');
}
