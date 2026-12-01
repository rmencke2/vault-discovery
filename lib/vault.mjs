// Reads an Obsidian vault (read-only) and parses notes. No dependencies.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;
const DATE_RE = /(\d{4}-\d{2}-\d{2})/;

async function listMarkdown(root) {
  const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue; // .obsidian, .trash, .git ...
      const full = path.join(dir, e.name);
      // Dirent.isFile/isDirectory are false for symlinks, so links are never followed.
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(full);
    }
  }
  await walk(root);
  return out;
}

export function parseFrontmatter(raw) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!m) return { data: {}, body: raw };
  const data = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && key) { (data[key] = Array.isArray(data[key]) ? data[key] : []).push(unquote(item[1])); continue; }
    const kv = /^([A-Za-z0-9_\- ]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    key = kv[1].trim().toLowerCase();
    const v = kv[2].trim();
    if (v === '') data[key] = [];
    else if (v.startsWith('[') && v.endsWith(']')) data[key] = v.slice(1, -1).split(',').map(unquote).filter(Boolean);
    else data[key] = unquote(v);
  }
  return { data, body: raw.slice(m[0].length) };
}
const unquote = (s) => s.trim().replace(/^["']|["']$/g, '');

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MON_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
function iso(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
    ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}
/** Dates written in a line: 2026-12-03, 3.12.2026, "3 Dec 2026", "Dec 3, 2026". A year is required (no guessing). */
export function findDates(line) {
  const out = [];
  for (const m of line.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) out.push(iso(+m[1], +m[2], +m[3]));
  for (const m of line.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(20\d{2})\b/g)) out.push(iso(+m[3], +m[2], +m[1]));
  for (const m of line.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MON_RE},?\\s+(20\\d{2})\\b`, 'gi'))) out.push(iso(+m[3], MON[m[2].toLowerCase().slice(0, 3)], +m[1]));
  for (const m of line.matchAll(new RegExp(`\\b${MON_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`, 'gi'))) out.push(iso(+m[3], MON[m[1].toLowerCase().slice(0, 3)], +m[2]));
  return [...new Set(out.filter(Boolean))];
}
const ACTION_HEADING = /(action|next steps?|follow[- ]?ups?|to[- ]?dos?|open (items|questions)|decisions? needed)/i;
const WAITING = /\b(waiting (on|for)|follow[- ]?up|remind me|don'?t forget|deadline|need to decide)\b/i;
const FLAG = /⏫|🔺|🔼|\burgent\b|\basap\b|\bcritical\b|#(?:p1|urgent|important)\b/iu;

function stripCode(text) {
  return text.replace(/```[\s\S]*?```/g, ' ').replace(/~~~[\s\S]*?~~~/g, ' ').replace(/`[^`\n]*`/g, ' ');
}

export function parseNote(rel, raw, stat) {
  const { data, body } = parseFrontmatter(raw);
  const title = path.posix.basename(rel).replace(/\.md$/i, '');

  const tagSet = new Set();
  const fmTags = data.tags ?? data.tag ?? [];
  for (const t of Array.isArray(fmTags) ? fmTags : String(fmTags).split(/[,\s]+/)) {
    const c = String(t).replace(/^#/, '').trim().toLowerCase();
    if (c) tagSet.add(c);
  }
  const prose = stripCode(body);
  for (const m of prose.matchAll(/(?:^|[\s(])#([\p{L}_][\p{L}\p{N}_\-/]*)/gu)) tagSet.add(m[1].toLowerCase());

  const links = [];
  for (const m of prose.matchAll(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) {
    const t = m[1].trim();
    if (t) links.push(t);
  }

  const headings = [];
  const tasks = [];
  const actions = [];
  const mentions = [];
  let inFence = false, section = '';
  const lines = body.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { headings.push(h[1]); section = h[1]; return; }
    // Obsidian Tasks statuses: [ ] todo, [/] in progress, [>] deferred are open; [x] done and [-] cancelled are not.
    let t = /^\s*(?:[-*+]|\d+[.)])\s+\[(.)\]\s+(.*)$/.exec(line);
    // Other ways people write a to-do: "TODO: …", "ACTION: …", "☐ …" (never lowercase "todo", to avoid prose).
    const alt = !t && (/^\s*(?:[-*+]\s+)?(?:TODO|TO-DO|ACTION)\s*[:\-]\s*(\S.*)$/.exec(line) || /^\s*(?:[-*+]\s+)?☐\s*(\S.*)$/u.exec(line));
    if (alt) t = [line, ' ', alt[1]];
    if (t && !t[2].trim()) t = null; // empty checkbox
    let hasDue = false;
    if (t) {
      const done = t[1] === 'x' || t[1] === 'X' || t[1] === '-';
      const due = /(?:📅|⏳|🛫|\bdue::?|@due\()\s*(\d{4}-\d{2}-\d{2})/u.exec(t[2]);
      hasDue = Boolean(due);
      tasks.push({ text: t[2].trim(), done, due: due ? due[1] : null, line: i + 1, flag: FLAG.test(t[2]), section });
    } else {
      const b = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
      if (b && ACTION_HEADING.test(section) && actions.length < 30) actions.push({ text: b[1].trim().slice(0, 200), line: i + 1, kind: 'heading' });
      else if (WAITING.test(line) && actions.length < 30) actions.push({ text: line.trim().slice(0, 200), line: i + 1, kind: 'keyword' });
    }
    if (!hasDue && !(t && t[1] !== ' ' && t[1] !== '/') && mentions.length < 20) {
      for (const d of findDates(line)) mentions.push({ date: d, text: line.trim().slice(0, 200), line: i + 1 });
    }
  });

  const reminders = [];
  for (const k of ['due', 'deadline', 'reminder', 'remind', 'review', 'renewal', 'expires']) {
    const v = data[k];
    const d = typeof v === 'string' ? DATE_RE.exec(v) : null;
    if (d) reminders.push({ key: k, date: d[1] });
  }

  return {
    path: rel, title, mtime: stat.mtimeMs, size: stat.size,
    tags: [...tagSet], links, headings, tasks, actions, mentions, reminders, frontmatter: data, body,
  };
}

export class Vault {
  constructor(root) {
    this.root = path.resolve(root);
    this.notes = new Map(); // rel path -> { note, mtimeMs, size }
  }

  /** Re-scan the vault; only changed files are re-read. Returns true if anything changed. */
  async refresh() {
    const files = await listMarkdown(this.root);
    const seen = new Set();
    let changed = false;
    for (const full of files) {
      const rel = path.relative(this.root, full).split(path.sep).join('/');
      seen.add(rel);
      let st;
      try { st = await fs.stat(full); } catch { continue; }
      if (st.size > MAX_BYTES) continue;
      const prev = this.notes.get(rel);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
      try {
        const raw = await fs.readFile(full, 'utf8');
        this.notes.set(rel, { note: parseNote(rel, raw, st), mtimeMs: st.mtimeMs, size: st.size });
        changed = true;
      } catch { /* unreadable: skip */ }
    }
    for (const rel of [...this.notes.keys()]) {
      if (!seen.has(rel)) { this.notes.delete(rel); changed = true; }
    }
    return changed;
  }

  all() { return [...this.notes.values()].map((e) => e.note); }
  get(rel) { return this.notes.get(rel)?.note ?? null; }

  /** Map a user-supplied path to a note path, refusing anything outside the vault. */
  safePath(input) {
    if (typeof input !== 'string' || !input || input.includes('\0')) return null;
    const norm = path.posix.normalize(input.replace(/\\/g, '/'));
    if (norm.startsWith('/') || norm.startsWith('..') || norm.split('/').some((s) => s.startsWith('.'))) return null;
    return this.notes.has(norm) ? norm : null;
  }
}
