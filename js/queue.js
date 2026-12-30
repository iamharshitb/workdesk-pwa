// ── WorkDesk merge queue ──────────────────────────────────────────────────
// Most data is one document per thing, so Firestore's own offline queue is
// enough. Three documents are shared lists saved as one block: a person's week,
// the calendar, and the streak. Queuing the whole block offline would, on
// reconnect, wipe out whatever others added in the meantime. So for these we
// queue the CHANGE ("add this task", "this event is now…") and apply it to the
// server's latest version in a transaction. js/firebase.js does the sending.
//
// Everything here is plain data and pure functions. A change applied twice
// gives the same result as once, so a repeat after a lost reply is harmless.

const KEY = 'wd_jobs';
let mem = null;                        // used when localStorage is not available

export function allJobs() {
  if (mem) return mem;
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { return []; }
}
function store(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); mem = null; } catch (e) { mem = list; }
  window.dispatchEvent(new CustomEvent('wd-jobs', { detail: list.length }));
}
export const jobsFor = path => allJobs().filter(j => j.path === path);
export function addJob(path, kind, args) {
  store([...allJobs(), { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), path, kind, args }]);
}
export function dropJobs(ids) { const s = new Set(ids); store(allJobs().filter(j => !s.has(j.id))); }

// ── what each kind of change does to a document ───────────────────────────
// Returns the fields to write, or null when there is nothing to do.
const APPLY = {
  // args: { week, add: [taskId], del: [taskId] }
  week(data, { week, add, del }) {
    const cur = data.sprint;
    const edit = ids => { const gone = new Set(del); return [...new Set([...(ids || []).filter(i => !gone.has(i)), ...add])]; };
    if (cur && cur.week === week) return { sprint: { week, ids: edit(cur.ids) } };
    if (cur && cur.week > week) {      // sent late: that week has already become "last week"
      return data.sprintPrev?.week === week ? { sprintPrev: { week, ids: edit(data.sprintPrev.ids) } } : null;
    }
    return { sprint: { week, ids: [...add] }, ...((cur?.ids || []).length ? { sprintPrev: { week: cur.week, ids: cur.ids } } : {}) };
  },
  // args: { ops: [{ date, key, ev }] }; ev null removes the event
  calendar(data, { ops }) {
    const all = parseCalendar(data);
    for (const { date, key, ev } of ops) {
      const list = (all[date] || []).slice(), at = list.findIndex(e => eventKey(e) === key);
      if (ev) { if (at < 0) list.push(ev); else list[at] = ev; } else if (at >= 0) list.splice(at, 1);
      if (list.length) all[date] = list; else delete all[date];
    }
    return { comms_calendar: JSON.stringify(all) };
  },
  // A routine changed offline before this device knew whether its new week had
  // started. args: { reset, parts: { memberId: status }, rest, at }. If someone
  // else has started the week since, only this change is added to theirs.
  routine(data, { reset, parts, rest, at }) {
    if (!data.members || data.routineWeek > reset.routineWeek) return null;
    const base = data.routineWeek === reset.routineWeek ? data : reset;
    const memberStatus = { ...base.memberStatus, ...parts };
    const out = { ...(base === reset ? reset : {}), ...rest, memberStatus };
    if (Object.keys(parts).length) {
      const all = data.members.length > 0 && data.members.every(m => memberStatus[m.id] === 'done');
      if (all) out.status = 'done'; else if (out.status === 'done' || (!out.status && base.status === 'done')) out.status = 'todo';
    }
    if (out.status) out.completedAt = out.status === 'done' ? { ms: at } : null;
    return out;
  },
  // args: { day: 'YYYY-MM-DD', by }
  streak: (data, { day, by }) => nextStreak(data, day, by),
};
export const applyJob = (job, data) => (APPLY[job.kind] ? APPLY[job.kind](data || {}, job.args) : null);
// a document as this person should see it: the saved copy plus their unsent changes
export const withJobs = (path, data) => jobsFor(path).reduce((d, j) => ({ ...d, ...(applyJob(j, d) || {}) }), data || {});

// ── a person's week ───────────────────────────────────────────────────────
export function weekChange(before, after) {
  const was = before && before.week === after.week ? before.ids || [] : [];
  const now = after.ids || [];
  return { week: after.week, add: now.filter(i => !was.includes(i)), del: was.filter(i => !now.includes(i)) };
}

// ── calendar ──────────────────────────────────────────────────────────────
export function parseCalendar(data) {
  try { return data && data.comms_calendar ? JSON.parse(data.comms_calendar) : {}; } catch (e) { return {}; }
}
const eventKey = e => (e.id !== undefined && e.id !== null ? 'i' + e.id : 'j' + JSON.stringify(e));   // very old events have no id
export function calendarChange(before, after) {
  const ops = [];
  for (const date of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = new Map((before[date] || []).map(e => [eventKey(e), e])), b = new Map((after[date] || []).map(e => [eventKey(e), e]));
    a.forEach((e, key) => { if (!b.has(key)) ops.push({ date, key, ev: null }); });
    b.forEach((e, key) => { if (!a.has(key) || JSON.stringify(a.get(key)) !== JSON.stringify(e)) ops.push({ date, key, ev: e }); });
  }
  return { ops };
}

// ── streak ────────────────────────────────────────────────────────────────
const pad = n => String(n).padStart(2, '0');
export const dayStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;   // local time, not UTC
const dayFrom = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

// The team streak after `by` finished something on `day`. It continues if the
// last finish was on the previous workday or on the weekend in between.
export function nextStreak(data, day, by) {
  const last = data.lastCompletedDate;
  if (last && last >= day) return null;            // that day already counts, or a later one does
  const prev = dayFrom(day);
  do prev.setDate(prev.getDate() - 1); while (prev.getDay() === 0 || prev.getDay() === 6);
  const l = last ? dayFrom(last) : null;
  const goesOn = !!l && (last === dayStr(prev) || (l > prev && (l.getDay() === 0 || l.getDay() === 6)));

  const now = goesOn ? (data.currentStreak || 0) + 1 : 1;
  const top = (data.topStreaks || []).slice();
  if (now >= 3) {                                  // the hall of fame keeps the best three, from 3 days up
    const name = by || 'Team', at = top.findIndex(s => s.name === name), entry = { streak: now, date: day, name };
    if (at < 0) top.push(entry); else if (now > top[at].streak) top[at] = entry;
    top.sort((a, b) => b.streak - a.streak); top.splice(3);
  }
  return { currentStreak: now, lastCompletedDate: day, longestStreak: Math.max(now, data.longestStreak || 0), topStreaks: top };
}
