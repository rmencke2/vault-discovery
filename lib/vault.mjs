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
  let inFence = false;
  const lines = body.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) headings.push(h[1]);
    const t = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (t) {
      const due = /(?:📅|⏳|🛫|\bdue::?|@due\()\s*(\d{4}-\d{2}-\d{2})/u.exec(t[2]);
      tasks.push({ text: t[2].trim(), done: t[1] !== ' ', due: due ? due[1] : null, line: i + 1 });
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
    tags: [...tagSet], links, headings, tasks, reminders, frontmatter: data, body,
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
