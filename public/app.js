// All note text is inserted via textContent / text nodes — never innerHTML.
const $ = (s) => document.querySelector(s);
const put = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(Boolean));
const main = $('#main'), qEl = $('#q'), noteEl = $('#note');
let token = localStorage.getItem('vd_token') || '';
let sel = -1, timer = null, seq = 0;

// Sign-in link: http://localhost:47821/#token=…  The part after # is never sent to the server or logged;
// it is stored in this browser and removed from the address bar straight away.
const fromLink = /^#token=([\w-]{24,})$/.exec(location.hash);
if (fromLink) { token = fromLink[1]; localStorage.setItem('vd_token', token); history.replaceState(null, '', location.pathname + location.search); }

function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c);
  return e;
}

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (r.status === 401) { token = ''; localStorage.removeItem('vd_token'); login('Token rejected — try again.'); throw new Error('auth'); }
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

function login(msg = '') {
  const inp = h('input', { type: 'password', placeholder: 'Access token', autocomplete: 'current-password', class: 'card' });
  const go = () => { token = inp.value.trim(); localStorage.setItem('vd_token', token); today(); };
  inp.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  put(main, h('h2', {}, 'Sign in'), msg && h('p', { class: 'p' }, msg), inp, h('button', { class: 'close', onclick: go }, 'Continue'));
  inp.focus();
}

const ago = (ms) => { const d = Math.floor((Date.now() - ms) / 864e5); return d < 1 ? 'today' : d === 1 ? 'yesterday' : d < 60 ? `${d}d ago` : `${Math.round(d / 30)}mo ago`; };

function highlight(text, terms) {
  const words = terms.filter((t) => t.length > 1).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return [text];
  const re = new RegExp(`(${words.join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? h('mark', {}, part) : part));
}
const queryTerms = (q) => q.replace(/"/g, ' ').split(/\s+/).filter((w) => w && !/^(-|\w+:)/.test(w));

function tagBtn(t) { return h('button', { class: 'tag', onclick: (e) => { e.stopPropagation(); qEl.value = `tag:${t}`; search(); } }, `#${t}`); }

function noteCard(n, terms = []) {
  return h('button', { class: 'card', onclick: () => openNote(n.path) },
    h('div', { class: 'row' }, h('span', { class: 't' }, n.title), n.mtime ? h('span', { class: 'p' }, ago(n.mtime)) : null),
    h('div', { class: 'p' }, n.path),
    n.snippet ? h('div', { class: 's' }, highlight(n.snippet, terms)) : null,
    n.tags?.length ? h('div', {}, n.tags.slice(0, 5).map(tagBtn)) : null);
}

function taskCard(k, today) {
  const over = k.due && k.due < today;
  return h('button', { class: 'card', onclick: () => openNote(k.path) },
    h('div', { class: 'row' }, h('span', {}, k.text.replace(/\s*(📅|⏳|🛫)\s*\d{4}-\d{2}-\d{2}/gu, '')),
      k.due ? h('span', { class: 'due' + (over ? ' over' : '') }, k.due) : null),
    h('div', { class: 'p' }, k.note));
}

function section(title, items, render) { return items?.length ? [h('h2', {}, title), items.map(render)] : []; }

function attentionCard(it) {
  const card = h('div', { class: 'card', role: 'button', tabindex: '0', onclick: () => openNote(it.path) });
  const hide = (days) => async (e) => {
    e.stopPropagation();
    try { await api('/api/dismiss', { method: 'POST', body: JSON.stringify({ key: it.key, days }) }); card.remove(); } catch { /* handled */ }
  };
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === card) openNote(it.path); });
  card.append(
    h('div', { class: 'row' }, h('span', {}, it.text), h('span', { class: 'due' + (/overdue|passed|today|tomorrow/.test(it.label) ? ' over' : '') }, it.label)),
    h('div', { class: 'row' }, h('span', { class: 'p' }, it.note),
      h('span', {}, h('button', { class: 'act', title: 'Hide for a week', onclick: hide(7) }, 'Snooze'),
        h('button', { class: 'act', title: 'Never show this again', onclick: hide(null) }, 'Dismiss'))));
  return card;
}

async function today() {
  sel = -1;
  try {
    const d = await api('/api/digest');
    const s = d.stats;
    put(main,
      h('div', { class: 'stats' }, `${s.notes} notes · ${s.tags} tags · ${s.openTasks} open tasks` + (s.overdueOld ? ` · ${s.overdueOld} overdue for 90+ days (not shown)` : '')),
      s.bulkTouchedNotes > s.notes * 0.2 ? h('div', { class: 'p' }, 'Many notes share one edit date (sync or import), so recency uses dates in note names and properties instead.') : null,
      d.attention.length ? section('Needs your attention', d.attention, attentionCard) : [h('h2', {}, 'Needs your attention'), h('div', { class: 'empty' }, 'Nothing urgent found. Add due dates (📅 2026-12-03) or an “Action items” heading to notes and they will show up here.')],
      section('Active topics (last 30 days)', d.threads, (t) => h('button', { class: 'card', onclick: () => { qEl.value = `tag:${t.tag}`; search(); } },
        h('div', { class: 'row' }, h('span', { class: 't' }, `#${t.tag}`), h('span', { class: 'p' }, `${t.count} notes`)), h('div', { class: 'p' }, `latest: ${t.latest.title}`))),
      section('Where open tasks are piling up', d.piles, (p) => h('button', { class: 'card', onclick: () => openNote(p.path) },
        h('div', { class: 'row' }, h('span', { class: 't' }, p.title), h('span', { class: 'due' }, `${p.count} open`)))),
      section('Important notes with open loops', d.openLoops, (p) => h('button', { class: 'card', onclick: () => openNote(p.path) },
        h('div', { class: 'row' }, h('span', { class: 't' }, p.title), h('span', { class: 'due' }, `${p.openTasks} open`)),
        h('div', { class: 'p' }, `linked from ${p.linkedFrom} notes · not touched in a while`))),
      section('Recent', d.recent, (n) => noteCard(n)),
      section('On this day', d.onThisDay, (n) => noteCard(n)),
      section('Worth revisiting', d.resurface, (n) => noteCard(n)));
  } catch (e) { if (e.message !== 'auth') put(main, h('div', { class: 'empty' }, 'Could not load the digest.')); }
}

async function search() {
  const q = qEl.value.trim();
  if (!q) return today();
  const mine = ++seq;
  try {
    const rows = await api('/api/search?q=' + encodeURIComponent(qEl.value));
    if (mine !== seq) return;
    sel = -1;
    const terms = queryTerms(q);
    put(main, rows.length ? rows.map((r) => noteCard(r, terms)) : h('div', { class: 'empty' }, 'No matches.'));
  } catch { /* handled in api() */ }
}

function renderInline(line, links) {
  const out = [];
  const re = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]*))?\]\]|(?:^|(?<=\s))#([\p{L}_][\p{L}\p{N}_\-/]*)/gu;
  let last = 0, m;
  while ((m = re.exec(line))) {
    out.push(line.slice(last, m.index));
    if (m[1]) {
      const p = links[m[1].trim().toLowerCase()];
      out.push(h('button', { class: 'wl' + (p ? '' : ' dead'), onclick: () => p && openNote(p) }, m[2] || m[1]));
    } else out.push(tagBtn(m[3].toLowerCase()));
    last = m.index + m[0].length;
  }
  out.push(line.slice(last));
  return out;
}

async function openNote(path) {
  try {
    const n = await api('/api/note?path=' + encodeURIComponent(path));
    const links = Object.fromEntries(n.links.filter((l) => l.path).map((l) => [l.target.toLowerCase(), l.path]));
    const body = [];
    let fence = false;
    for (const line of n.body.split('\n')) {
      if (/^\s*```/.test(line)) { fence = !fence; continue; }
      const hd = !fence && /^(#{1,6})\s+(.*)$/.exec(line);
      if (hd) body.push(h('h3', {}, hd[2]));
      else if (/^\s*[-*+]\s+\[[ xX]\]/.test(line)) body.push(h('p', { class: 'task' }, renderInline(line.trim(), links)));
      else if (line.trim()) body.push(h('p', {}, fence ? line : renderInline(line, links)));
    }
    put(noteEl, h('div', { class: 'inner' },
      h('button', { class: 'close', onclick: closeNote }, '← Back'),
      h('h1', {}, n.title), h('div', { class: 'p' }, n.path), h('div', {}, n.tags.map(tagBtn)),
      h('div', { class: 'body' }, body),
      ...section('Linked from', n.backlinks, (b) => h('button', { class: 'card', onclick: () => openNote(b.path) }, b.title)),
      ...section('Related', n.related, (r) => noteCard(r))));
    noteEl.hidden = false; noteEl.scrollTop = 0;
  } catch { /* handled */ }
}
const closeNote = () => { noteEl.hidden = true; };

qEl.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 120); });
qEl.addEventListener('keydown', (e) => {
  const cards = [...main.querySelectorAll('.card')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    sel = Math.max(0, Math.min(cards.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1)));
    cards.forEach((c, i) => c.classList.toggle('sel', i === sel));
    cards[sel]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && cards[Math.max(sel, 0)]) cards[Math.max(sel, 0)].click();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (!noteEl.hidden) closeNote(); else if (qEl.value) { qEl.value = ''; today(); } }
  else if ((e.key === '/' && document.activeElement !== qEl) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); qEl.focus(); qEl.select(); }
});

token ? today() : login();
