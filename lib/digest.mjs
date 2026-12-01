// "What should I look at today?" — built purely from the vault's own contents, no model calls.
//
// The key idea: don't trust file edit times alone (a sync or import can stamp thousands of notes with one
// day) and don't list every open task (a big vault has thousands). Instead each note gets an "effective date"
// (date in its name, then its properties, then its edit time unless that day is a bulk-touch), and items are
// scored by how actionable they look: due dates, priority flags, action-item headings, waiting-on lines and
// dates written in the text.
import crypto from 'node:crypto';

const DAY = 864e5;
const dayNum = (s) => Math.floor(Date.parse(s + 'T00:00:00Z') / DAY);
export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };
export const itemKey = (kind, path, text) => crypto.createHash('sha1').update(`${kind}|${path}|${text}`).digest('hex').slice(0, 12);

/** Per-note date that says when the note is really "from". null = unknown. */
export function effectiveDates(notes) {
  const perDay = new Map();
  for (const n of notes) { const d = new Date(n.mtime).toISOString().slice(0, 10); perDay.set(d, (perDay.get(d) ?? 0) + 1); }
  const bulk = Math.max(30, notes.length * 0.03);
  const bulkDays = new Set([...perDay].filter(([, c]) => c > bulk).map(([d]) => d));
  const out = new Map();
  for (const n of notes) {
    let when = null;
    const name = /(\d{4}-\d{2}-\d{2})/.exec(n.title);
    if (name) when = Date.parse(name[1] + 'T12:00:00Z');
    if (when == null) {
      for (const k of ['updated', 'modified', 'date', 'created']) {
        const m = /(\d{4}-\d{2}-\d{2})/.exec(String(n.frontmatter[k] ?? ''));
        if (m) { when = Date.parse(m[1] + 'T12:00:00Z'); break; }
      }
    }
    if (when == null && !bulkDays.has(new Date(n.mtime).toISOString().slice(0, 10))) when = n.mtime;
    out.set(n.path, when);
  }
  return { when: out, bulkNotes: notes.filter((n) => bulkDays.has(new Date(n.mtime).toISOString().slice(0, 10))).length };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function buildDigest(allNotes, index, today = localDate(), nowMs = Date.now(), dismissed = new Map(), opts = {}) {
  // Folders listed in config "ignoreFolders" still show up in search but never in the digest.
  const ign = (opts.ignoreFolders ?? []).map((f) => f.toLowerCase().replace(/^\/+|\/+$/g, '') + '/');
  const notes = ign.length ? allNotes.filter((n) => !ign.some((f) => n.path.toLowerCase().startsWith(f))) : allNotes;
  const t = dayNum(today);
  const { when, bulkNotes } = effectiveDates(notes);
  const age = (n) => (when.get(n.path) == null ? Infinity : (nowMs - when.get(n.path)) / DAY);
  const hidden = (key) => { const u = dismissed.get(key); return u != null && u > nowMs; };
  const slim = (n) => ({ path: n.path, title: n.title, mtime: when.get(n.path) ?? n.mtime, tags: n.tags });

  // Template checklists (the same task text repeated across many notes, e.g. a person-note or meeting template)
  // are boilerplate, not things to do: drop them everywhere.
  const norm = (x) => x.toLowerCase().replace(/(📅|⏳|🛫)\s*\d{4}-\d{2}-\d{2}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const spread = new Map();
  for (const n of notes) for (const k of n.tasks) if (!k.done) { const key = norm(k.text); if (!spread.has(key)) spread.set(key, new Set()); spread.get(key).add(n.path); }
  const isTemplate = (k) => (spread.get(norm(k.text))?.size ?? 0) >= 4;
  let templateTasks = 0;
  const open = [];
  for (const n of notes) for (const k of n.tasks) {
    if (k.done) continue;
    if (isTemplate(k)) { templateTasks++; continue; }
    open.push({ ...k, path: n.path, note: n.title, mtime: n.mtime, age: age(n) });
  }
  const days = (k) => (k.due ? dayNum(k.due) - t : null);
  const sortDue = (a, b) => a.due.localeCompare(b.due);

  // ---- "Needs your attention": one ranked list across every signal ----
  const items = [];
  const push = (kind, label, text, n, score) => {
    const key = itemKey(kind, n.path, text);
    if (!hidden(key)) items.push({ key, kind, label, text, path: n.path, note: n.title, score });
  };
  const byPath = new Map(notes.map((n) => [n.path, n]));
  const clean = (s) => s.replace(/\s*(📅|⏳|🛫)\s*\d{4}-\d{2}-\d{2}/gu, '').replace(/[⏫🔺🔼]/gu, '').trim();

  // Notes that hold a huge pile of unchecked boxes (an inbox dump, an import) say nothing about what matters now.
  const openCount = new Map();
  for (const k of open) openCount.set(k.path, (openCount.get(k.path) ?? 0) + 1);
  const dump = (p) => (openCount.get(p) ?? 0) > 50;

  // Items that depend on "recent" are windowed: start at 30 days and widen (90, 365 days) until there is enough
  // to show, so a vault that has been quiet for months still gets its latest open items, labelled with their age.
  const windowed = [];
  const later = (kind, label, text, n, base, a) => {
    const key = itemKey(kind, n.path, text);
    if (!hidden(key) && Number.isFinite(a)) windowed.push({ key, kind, label, text, path: n.path, note: n.title, score: base - Math.min(a, 365) / 12, a });
  };
  let overdueOld = 0;
  for (const k of open) {
    const n = byPath.get(k.path);
    const d = days(k);
    if (d != null) {
      if (d < -90) { overdueOld++; continue; }
      const label = d < 0 ? `${plural(-d, 'day')} overdue` : d === 0 ? 'due today' : d === 1 ? 'due tomorrow' : d <= 7 ? `due in ${d} days` : null;
      if (label) push('task', label, clean(k.text), n, d < 0 ? 100 - -d / 3 : 104 - d * 3);
    } else if (dump(k.path)) continue;
    else if (k.flag) later('task', 'flagged priority', clean(k.text), n, 72, k.age);
    else if (ACTION.test(k.section ?? '')) later('task', 'action item', clean(k.text), n, 66, k.age);
  }
  for (const n of notes) {
    for (const r of n.reminders) {
      const d = dayNum(r.date) - t;
      if (d >= -3 && d <= 14) push('reminder', d < 0 ? `${r.key} was ${plural(-d, 'day')} ago` : d === 0 ? `${r.key} today` : `${r.key} in ${plural(d, 'day')}`, n.title, n, 88 - Math.abs(d) * 2);
    }
    for (const m of n.mentions) {
      const d = dayNum(m.date) - t;
      if (d >= -3 && d <= 14) push('date', d < 0 ? `date passed ${plural(-d, 'day')} ago` : d === 0 ? 'date is today' : `date in ${plural(d, 'day')}`, m.text, n, 62 - Math.max(d, 0) * 2);
    }
    if (!dump(n.path)) for (const x of n.actions) later('action', x.kind === 'heading' ? 'action item' : 'follow-up', x.text, n, x.kind === 'heading' ? 66 : 55, age(n));
  }
  let win = 3650;
  for (const w of [30, 90, 365]) if (windowed.filter((x) => x.a <= w).length >= 8) { win = w; break; }
  const ageLabel = (a) => (a <= 30 ? '' : a < 60 ? ' · 1 month ago' : a < 365 ? ` · ${Math.round(a / 30)} months ago` : ` · ${Math.round(a / 365)}y ago`);
  for (const x of windowed) if (x.a <= win) items.push({ ...x, label: x.label + ageLabel(x.a) });
  items.sort((a, b) => b.score - a.score);
  const perNote = new Map();
  const attention = [];
  for (const it of items) {
    const c = perNote.get(it.path) ?? 0;
    if (c >= 3 || attention.some((x) => x.path === it.path && x.text === it.text)) continue;
    perNote.set(it.path, c + 1);
    attention.push({ ...it, score: Math.round(it.score) });
    if (attention.length >= 15) break;
  }

  // ---- supporting views ----
  const dated = (k) => k.due != null;
  const overdue = open.filter((k) => dated(k) && days(k) < 0 && days(k) >= -90).sort(sortDue).slice(0, 25);
  const dueSoon = open.filter((k) => dated(k) && days(k) >= 0 && days(k) <= 7).sort(sortDue).slice(0, 25);
  const reminders = [];
  for (const n of notes) for (const r of n.reminders) {
    const d = dayNum(r.date) - t;
    if (d >= -3 && d <= 14) reminders.push({ path: n.path, note: n.title, key: r.key, date: r.date, inDays: d });
  }
  reminders.sort((a, b) => a.date.localeCompare(b.date));

  const undated = open.filter((k) => !k.due);
  const openRecent = undated.filter((k) => k.age <= 14).sort((a, b) => a.age - b.age).slice(0, 15);
  const staleTasks = undated.filter((k) => k.age > 60 && k.age !== Infinity).sort((a, b) => b.age - a.age).slice(0, 10);

  // Where open tasks are piling up in notes that are actually live.
  const counts = new Map();
  for (const k of open) if (k.age <= 45 && !dump(k.path)) counts.set(k.path, (counts.get(k.path) ?? 0) + 1);
  const piles = [...counts].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([p, count]) => ({ path: p, title: byPath.get(p).title, count }));

  // Topics with recent activity (tags on notes dated in the last 30 days).
  const tagActivity = new Map();
  for (const n of notes) if (age(n) <= 30) for (const tg of n.tags) {
    if (tg === 'moc') continue;
    const e = tagActivity.get(tg) ?? { tag: tg, count: 0, latest: n };
    e.count++; if ((when.get(n.path) ?? 0) > (when.get(e.latest.path) ?? 0)) e.latest = n;
    tagActivity.set(tg, e);
  }
  const threads = [...tagActivity.values()].filter((e) => e.count >= 2).sort((a, b) => b.count - a.count).slice(0, 8)
    .map((e) => ({ tag: e.tag, count: e.count, latest: { path: e.latest.path, title: e.latest.title } }));

  // Important-looking notes (well linked) that carry open tasks but haven't been touched in a while.
  const openBy = new Map();
  for (const k of open) openBy.set(k.path, (openBy.get(k.path) ?? 0) + 1);
  const openLoops = notes.filter((n) => openBy.has(n.path) && !dump(n.path) && age(n) > 60 && (index.backlinks.get(n.path)?.size ?? 0) >= 1)
    .map((n) => ({ n, s: (index.backlinks.get(n.path).size) * 2 + Math.min(openBy.get(n.path), 10) }))
    .sort((a, b) => b.s - a.s).slice(0, 6)
    .map(({ n }) => ({ path: n.path, title: n.title, openTasks: openBy.get(n.path), linkedFrom: index.backlinks.get(n.path).size }));

  const withDate = notes.filter((n) => when.get(n.path) != null).sort((a, b) => when.get(b.path) - when.get(a.path));
  const recent = (withDate.length >= 5 ? withDate : [...notes].sort((a, b) => b.mtime - a.mtime)).slice(0, 10).map(slim);

  const md = today.slice(5);
  const onThisDay = notes.filter((n) => {
    const m = /(\d{4})-(\d{2}-\d{2})/.exec(n.title);
    return m && m[2] === md && m[1] < today.slice(0, 4);
  }).sort((a, b) => b.title.localeCompare(a.title)).slice(0, 5).map(slim);

  const score = (n) => (index.backlinks.get(n.path)?.size ?? 0) * 2 + n.tags.length + Math.log10(1 + n.size);
  const pool = notes.filter((n) => age(n) > 90 && !/^\d{4}-\d{2}-\d{2}/.test(n.title)).sort((a, b) => score(b) - score(a)).slice(0, 50);
  const resurface = pool.map((n) => [hash(today + n.path), n]).sort((a, b) => a[0] - b[0]).slice(0, 5).map(([, n]) => slim(n));

  const orphans = notes.filter((n) => n.links.length === 0 && !(index.backlinks.get(n.path)?.size)).length;

  return {
    today, attention, threads, piles, openLoops,
    overdue, dueSoon, reminders, openRecent, staleTasks, recent, onThisDay, resurface,
    stats: { notes: allNotes.length, tags: index.tags().length, openTasks: open.length, orphans, overdueOld, templateTasks, bulkTouchedNotes: bulkNotes },
  };
}
const ACTION = /(action|next steps?|follow[- ]?ups?|to[- ]?dos?|open (items|questions)|decisions? needed)/i;
