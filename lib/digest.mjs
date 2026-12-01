// "What should I look at today?" — built purely from the vault's own contents.
const DAY = 864e5;
const dayNum = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / DAY);
export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }

export function buildDigest(notes, index, today = localDate(), nowMs = Date.now()) {
  const t = dayNum(today);
  const open = [];
  for (const n of notes) for (const k of n.tasks) if (!k.done) open.push({ ...k, path: n.path, note: n.title, mtime: n.mtime });
  const days = (k) => (k.due ? dayNum(k.due) - t : null);
  const sortDue = (a, b) => a.due.localeCompare(b.due);

  const overdue = open.filter((k) => k.due && days(k) < 0).sort(sortDue).slice(0, 25);
  const dueSoon = open.filter((k) => k.due && days(k) >= 0 && days(k) <= 7).sort(sortDue).slice(0, 25);
  const undated = open.filter((k) => !k.due);
  const openRecent = undated.filter((k) => nowMs - k.mtime < 14 * DAY).sort((a, b) => b.mtime - a.mtime).slice(0, 15);
  const staleTasks = undated.filter((k) => nowMs - k.mtime > 60 * DAY).sort((a, b) => a.mtime - b.mtime).slice(0, 10);

  const reminders = [];
  for (const n of notes) for (const r of n.reminders) {
    const d = dayNum(r.date) - t;
    if (d >= -3 && d <= 14) reminders.push({ path: n.path, note: n.title, key: r.key, date: r.date, inDays: d });
  }
  reminders.sort((a, b) => a.date.localeCompare(b.date));

  const slim = (n) => ({ path: n.path, title: n.title, mtime: n.mtime, tags: n.tags });
  const recent = [...notes].sort((a, b) => b.mtime - a.mtime).slice(0, 10).map(slim);

  const md = today.slice(5);
  const onThisDay = notes.filter((n) => {
    const m = /(\d{4})-(\d{2}-\d{2})/.exec(n.title);
    return m && m[2] === md && m[1] < today.slice(0, 4);
  }).sort((a, b) => b.title.localeCompare(a.title)).slice(0, 5).map(slim);

  const score = (n) => (index.backlinks.get(n.path)?.size ?? 0) * 2 + n.tags.length + Math.log10(1 + n.size);
  const pool = notes.filter((n) => nowMs - n.mtime > 90 * DAY && !/^\d{4}-\d{2}-\d{2}/.test(n.title))
    .sort((a, b) => score(b) - score(a)).slice(0, 50);
  const resurface = pool.map((n) => [hash(today + n.path), n]).sort((a, b) => a[0] - b[0]).slice(0, 5).map(([, n]) => slim(n));

  const orphans = notes.filter((n) => n.links.length === 0 && !(index.backlinks.get(n.path)?.size)).length;

  return {
    today, overdue, dueSoon, reminders, openRecent, staleTasks, recent, onThisDay, resurface,
    stats: { notes: notes.length, tags: index.tags().length, openTasks: open.length, orphans },
  };
}
